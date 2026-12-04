use std::{
    cell::RefCell,
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::Mutex,
};

use borsh::BorshDeserialize;
use pulse_pm::{
    error::PulseError,
    instruction::PulseInstruction,
    pm_amm_math::{
        cdf_e9, compute_dynamic_l_target, inv_cdf_e9, invariant_residual_e6, phi_and_cdf_e9,
        phi_e9, quote_buy_no, quote_buy_yes, quote_sell_no, quote_sell_yes, reserves_from_z_l,
        z_from_reserves, FP_SCALE, Z_MAX_E9,
    },
    processor::{compute_maint_margin_e6, compute_perp_equity, process_instruction, sync_dynamic_liquidity},
    state::{
        Market, PerpPosition, ProtocolConfig, SpotPosition, UserAccount, DIR_LONG_YES,
        DIR_SHORT_YES, INITIAL_INSURANCE_RESERVE_E6, OUTCOME_NO, OUTCOME_YES, STATUS_ACTIVE,
        STATUS_RESOLVED_NO, STATUS_RESOLVED_YES, TAG_CONFIG, TAG_MARKET, TAG_PERP, TAG_SPOT,
        TAG_USER,
    },
};
use solana_program::{
    account_info::AccountInfo,
    clock::Clock,
    entrypoint::ProgramResult,
    instruction::Instruction,
    program_error::ProgramError,
    program_stubs::{set_syscall_stubs, SyscallStubs},
    pubkey::Pubkey,
    rent::Rent,
    system_program,
};

// ============================================================================
// High-Precision Reference Math (f64, test-only) for Verification & LVR Sim
// ============================================================================

fn ref_phi_f64(z: f64) -> f64 {
    (-0.5 * z * z).exp() / (2.0 * std::f64::consts::PI).sqrt()
}

/// High-precision standard normal CDF via composite Simpson's rule (< 1e-14 error).
fn ref_cdf_f64(z: f64) -> f64 {
    if z == 0.0 {
        return 0.5;
    }
    let sign = if z >= 0.0 { 1.0 } else { -1.0 };
    let x = z.abs().min(8.5);
    let n: usize = 2000;
    let h = x / (n as f64);
    let mut sum = ref_phi_f64(0.0) + ref_phi_f64(x);
    for i in 1..n {
        let t = (i as f64) * h;
        let coeff = if i % 2 == 0 { 2.0 } else { 4.0 };
        sum += coeff * ref_phi_f64(t);
    }
    let integral = sum * h / 3.0;
    (0.5 + sign * integral).clamp(0.0, 1.0)
}

// ============================================================================
// Deterministic In-Memory Solana Runtime Harness (Tests Exact Production Entry)
// ============================================================================

static RUNTIME_LOCK: Mutex<()> = Mutex::new(());

thread_local! {
    static MOCK_CLOCK_TS: RefCell<i64> = const { RefCell::new(1_796_400_000) };
    static MOCK_PROGRAM_ID: RefCell<Pubkey> = const { RefCell::new(Pubkey::new_from_array([0u8; 32])) };
    static PENDING_OWNER_UPDATES: RefCell<HashMap<Pubkey, Pubkey>> = RefCell::new(HashMap::new());
}

struct TestSyscallStubs;

impl SyscallStubs for TestSyscallStubs {
    fn sol_log(&self, _message: &str) {}

    fn sol_get_clock_sysvar(&self, var_addr: *mut u8) -> u64 {
        let ts = MOCK_CLOCK_TS.with(|c| *c.borrow());
        let clock = Clock {
            slot: 300_000_000,
            epoch_start_timestamp: ts - 100_000,
            epoch: 700,
            leader_schedule_epoch: 701,
            unix_timestamp: ts,
        };
        unsafe {
            std::ptr::write(var_addr as *mut Clock, clock);
        }
        0
    }

    fn sol_get_rent_sysvar(&self, var_addr: *mut u8) -> u64 {
        let rent = Rent::default();
        unsafe {
            std::ptr::write(var_addr as *mut Rent, rent);
        }
        0
    }

    fn sol_invoke_signed(
        &self,
        instruction: &Instruction,
        account_infos: &[AccountInfo],
        signers_seeds: &[&[&[u8]]],
    ) -> ProgramResult {
        if instruction.program_id != system_program::ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        if instruction.data.len() < 4 {
            return Err(ProgramError::InvalidInstructionData);
        }
        let disc = u32::from_le_bytes(instruction.data[0..4].try_into().unwrap());
        let prog_id = MOCK_PROGRAM_ID.with(|p| *p.borrow());

        // Collect all PDA signers verified by real create_program_address.
        let mut derived_signers: Vec<Pubkey> = Vec::new();
        for seeds in signers_seeds {
            let derived = Pubkey::create_program_address(seeds, &prog_id)
                .map_err(|_| ProgramError::InvalidSeeds)?;
            derived_signers.push(derived);
        }

        match disc {
            0 => {
                // CreateAccount { lamports: u64, space: u64, owner: Pubkey }
                let lamports = u64::from_le_bytes(instruction.data[4..12].try_into().unwrap());
                let space = u64::from_le_bytes(instruction.data[12..20].try_into().unwrap()) as usize;
                let owner = Pubkey::new_from_array(instruction.data[20..52].try_into().unwrap());

                let from_key = instruction.accounts[0].pubkey;
                let to_key = instruction.accounts[1].pubkey;

                let from_info = account_infos.iter().find(|a| *a.key == from_key).unwrap();
                let to_info = account_infos.iter().find(|a| *a.key == to_key).unwrap();

                if !from_info.is_signer {
                    return Err(ProgramError::MissingRequiredSignature);
                }
                if !to_info.is_signer && !derived_signers.contains(&to_key) {
                    return Err(ProgramError::MissingRequiredSignature);
                }
                if to_info.data_len() != 0 {
                    return Err(ProgramError::AccountAlreadyInitialized);
                }

                let mut from_l = from_info.try_borrow_mut_lamports()?;
                let mut to_l = to_info.try_borrow_mut_lamports()?;
                if **from_l < lamports {
                    return Err(ProgramError::InsufficientFunds);
                }
                **from_l -= lamports;
                **to_l += lamports;

                // Allocate new zeroed buffer for the created PDA.
                let leaked: &'static mut [u8] = Box::leak(vec![0u8; space].into_boxed_slice());
                *to_info.data.borrow_mut() = leaked;

                PENDING_OWNER_UPDATES.with(|m| {
                    m.borrow_mut().insert(to_key, owner);
                });
                Ok(())
            }
            1 => {
                // Assign { owner }
                let owner = Pubkey::new_from_array(instruction.data[4..36].try_into().unwrap());
                let target_key = instruction.accounts[0].pubkey;
                if !derived_signers.contains(&target_key) {
                    return Err(ProgramError::MissingRequiredSignature);
                }
                PENDING_OWNER_UPDATES.with(|m| {
                    m.borrow_mut().insert(target_key, owner);
                });
                Ok(())
            }
            2 => {
                // Transfer { lamports }
                let lamports = u64::from_le_bytes(instruction.data[4..12].try_into().unwrap());
                let from_key = instruction.accounts[0].pubkey;
                let to_key = instruction.accounts[1].pubkey;
                let from_info = account_infos.iter().find(|a| *a.key == from_key).unwrap();
                let to_info = account_infos.iter().find(|a| *a.key == to_key).unwrap();
                let mut from_l = from_info.try_borrow_mut_lamports()?;
                let mut to_l = to_info.try_borrow_mut_lamports()?;
                **from_l -= lamports;
                **to_l += lamports;
                Ok(())
            }
            8 => {
                // Allocate { space }
                let space = u64::from_le_bytes(instruction.data[4..12].try_into().unwrap()) as usize;
                let target_key = instruction.accounts[0].pubkey;
                if !derived_signers.contains(&target_key) {
                    return Err(ProgramError::MissingRequiredSignature);
                }
                let to_info = account_infos.iter().find(|a| *a.key == target_key).unwrap();
                let leaked: &'static mut [u8] = Box::leak(vec![0u8; space].into_boxed_slice());
                *to_info.data.borrow_mut() = leaked;
                Ok(())
            }
            _ => Err(ProgramError::InvalidInstructionData),
        }
    }
}

#[derive(Clone)]
struct StoredAccount {
    lamports: u64,
    data: Vec<u8>,
    owner: Pubkey,
    executable: bool,
}

struct TestBank {
    program_id: Pubkey,
    accounts: HashMap<Pubkey, StoredAccount>,
    now_ts: i64,
}

impl TestBank {
    fn new(start_ts: i64) -> Self {
        let _ = set_syscall_stubs(Box::new(TestSyscallStubs));
        let program_id = Pubkey::new_from_array([
            0x50, 0x75, 0x6c, 0x73, 0x65, 0x50, 0x4d, 0x31, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66,
            0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x01, 0x02, 0x03, 0x04, 0x05,
            0x06, 0x07, 0x08, 0x09,
        ]);
        let mut accounts = HashMap::new();
        accounts.insert(
            system_program::ID,
            StoredAccount {
                lamports: 1,
                data: vec![],
                owner: Pubkey::new_from_array([0xFF; 32]),
                executable: true,
            },
        );
        Self {
            program_id,
            accounts,
            now_ts: start_ts,
        }
    }

    fn create_funded_wallet(&mut self, seed_byte: u8) -> Pubkey {
        let pk = Pubkey::new_from_array([seed_byte; 32]);
        self.accounts.insert(
            pk,
            StoredAccount {
                lamports: 100_000_000_000, // 100 SOL
                data: vec![],
                owner: system_program::ID,
                executable: false,
            },
        );
        pk
    }

    fn warp(&mut self, delta_secs: i64) {
        self.now_ts += delta_secs;
    }

    fn execute(
        &mut self,
        metas: &[(Pubkey, bool, bool)], // (pubkey, is_signer, is_writable)
        ix: &PulseInstruction,
    ) -> ProgramResult {
        MOCK_CLOCK_TS.with(|c| *c.borrow_mut() = self.now_ts);
        MOCK_PROGRAM_ID.with(|p| *p.borrow_mut() = self.program_id);
        PENDING_OWNER_UPDATES.with(|m| m.borrow_mut().clear());

        let ix_data = borsh::to_vec(ix).unwrap();

        // Snapshot accounts so failed transactions cleanly roll back.
        let mut keys: Vec<Pubkey> = Vec::with_capacity(metas.len());
        let mut owners: Vec<Pubkey> = Vec::with_capacity(metas.len());
        let mut lamports_vec: Vec<u64> = Vec::with_capacity(metas.len());
        let mut datas: Vec<Vec<u8>> = Vec::with_capacity(metas.len());
        let mut execs: Vec<bool> = Vec::with_capacity(metas.len());

        for (pk, _, _) in metas {
            let stored = self.accounts.get(pk).cloned().unwrap_or(StoredAccount {
                lamports: 0,
                data: vec![],
                owner: system_program::ID,
                executable: false,
            });
            keys.push(*pk);
            owners.push(stored.owner);
            lamports_vec.push(stored.lamports);
            datas.push(stored.data);
            execs.push(stored.executable);
        }

        let res = {
            let mut infos: Vec<AccountInfo> = Vec::with_capacity(metas.len());
            // Split mutable borrows via raw pointers safely (distinct indices).
            let lamports_ptr = lamports_vec.as_mut_ptr();
            let datas_ptr = datas.as_mut_ptr();
            for i in 0..metas.len() {
                let (_, is_signer, is_writable) = metas[i];
                let lamports_ref: &mut u64 = unsafe { &mut *lamports_ptr.add(i) };
                let data_ref: &mut [u8] = unsafe { (*datas_ptr.add(i)).as_mut_slice() };
                infos.push(AccountInfo::new(
                    &keys[i],
                    is_signer,
                    is_writable,
                    lamports_ref,
                    data_ref,
                    &owners[i],
                    execs[i],
                    0,
                ));
            }

            let out = process_instruction(&self.program_id, &infos, &ix_data);
            if out.is_ok() {
                // Commit mutated state back into TestBank.
                let owner_updates = PENDING_OWNER_UPDATES.with(|m| m.borrow().clone());
                for i in 0..metas.len() {
                    let pk = keys[i];
                    let new_owner = owner_updates.get(&pk).copied().unwrap_or(owners[i]);
                    let new_lamports = infos[i].lamports();
                    let new_data = infos[i].data.borrow().to_vec();
                    self.accounts.insert(
                        pk,
                        StoredAccount {
                            lamports: new_lamports,
                            data: new_data,
                            owner: new_owner,
                            executable: execs[i],
                        },
                    );
                }
            }
            out
        };

        res
    }

    fn get_config(&self) -> ProtocolConfig {
        let (pda, _) = ProtocolConfig::pda(&self.program_id);
        ProtocolConfig::try_from_slice(&self.accounts[&pda].data).unwrap()
    }

    fn get_user(&self, user: &Pubkey) -> UserAccount {
        let (pda, _) = UserAccount::pda(&self.program_id, user);
        UserAccount::try_from_slice(&self.accounts[&pda].data).unwrap()
    }

    fn get_market(&self, market_id: u64) -> Market {
        let (pda, _) = Market::pda(&self.program_id, market_id);
        Market::try_from_slice(&self.accounts[&pda].data).unwrap()
    }

    fn get_spot(&self, market_id: u64, user: &Pubkey) -> SpotPosition {
        let (mpda, _) = Market::pda(&self.program_id, market_id);
        let (spda, _) = SpotPosition::pda(&self.program_id, &mpda, user);
        SpotPosition::try_from_slice(&self.accounts[&spda].data).unwrap()
    }

    fn get_perp(&self, market_id: u64, user: &Pubkey) -> PerpPosition {
        let (mpda, _) = Market::pda(&self.program_id, market_id);
        let (ppda, _) = PerpPosition::pda(&self.program_id, &mpda, user);
        PerpPosition::try_from_slice(&self.accounts[&ppda].data).unwrap()
    }
}

fn pad_bytes<const N: usize>(s: &str) -> [u8; N] {
    let mut out = [0u8; N];
    let b = s.as_bytes();
    let len = b.len().min(N);
    out[..len].copy_from_slice(&b[..len]);
    out
}

// ============================================================================
// TEST 1: Normal PDF & CDF Accuracy (< 1e-7) & Monotonicity across z in [-5, 5]
// ============================================================================

#[test]
fn test_math_phi_and_cdf_accuracy_and_monotonicity() {
    let mut max_phi_err: f64 = 0.0;
    let mut max_cdf_err: f64 = 0.0;
    let mut prev_cdf: i128 = -1;

    for i in -5000..=5000 {
        let z_e9 = (i as i128) * 1_000_000; // step 0.001
        let z_f64 = (i as f64) / 1000.0;

        let (phi_int, cdf_int) = phi_and_cdf_e9(z_e9);
        assert_eq!(phi_int, phi_e9(z_e9));
        assert_eq!(cdf_int, cdf_e9(z_e9));

        // Strict non-decreasing monotonicity
        assert!(
            cdf_int >= prev_cdf,
            "CDF monotonicity violated at z={}: {} < {}",
            z_f64,
            cdf_int,
            prev_cdf
        );
        prev_cdf = cdf_int;

        // Exact symmetry Phi(-z) + Phi(z) == 1.0
        let (_, cdf_neg) = phi_and_cdf_e9(-z_e9);
        assert_eq!(cdf_int + cdf_neg, FP_SCALE, "CDF symmetry broken at z={}", z_f64);

        let phi_err = ((phi_int as f64) / 1e9 - ref_phi_f64(z_f64)).abs();
        let cdf_err = ((cdf_int as f64) / 1e9 - ref_cdf_f64(z_f64)).abs();
        if phi_err > max_phi_err {
            max_phi_err = phi_err;
        }
        if cdf_err > max_cdf_err {
            max_cdf_err = cdf_err;
        }
    }

    println!(
        "[MATH] z in [-5, 5] (10,001 pts): max_phi_err = {:.3e}, max_cdf_err = {:.3e}",
        max_phi_err, max_cdf_err
    );
    assert!(max_phi_err < 1e-7, "phi error too high: {}", max_phi_err);
    assert!(max_cdf_err < 1e-7, "cdf error too high: {}", max_cdf_err);
    assert_eq!(cdf_e9(0), 500_000_000);

    // Verify inv_cdf round-trip across [0.001, 0.999]
    for p_bps in (10..=9990).step_by(37) {
        let p_e9 = (p_bps as u64) * 100_000;
        let z = inv_cdf_e9(p_e9).unwrap();
        let p_back = cdf_e9(z) as u64;
        let diff = p_e9.abs_diff(p_back);
        assert!(
            diff <= 2,
            "inv_cdf round-trip drift: p={} -> z={} -> p_back={} (diff={})",
            p_e9,
            z,
            p_back,
            diff
        );
    }
}

// ============================================================================
// TEST 2: pm-AMM Invariant Residual |f(x, y; L)| <= 2 micro-units
// ============================================================================

#[test]
fn test_pm_amm_invariant_residual_bounds() {
    let ls = [100_000_000u64, 10_000_000_000u64, 1_000_000_000_000u64]; // $100, $10k, $1M
    let mut max_res: i128 = 0;

    for &l in &ls {
        for p_pct in 1..=99 {
            let p_e9 = (p_pct as u64) * 10_000_000;
            let z = inv_cdf_e9(p_e9).unwrap();
            let (x, y) = reserves_from_z_l(z, l).unwrap();
            let res = invariant_residual_e6(x, y, l).unwrap().abs();
            if res > max_res {
                max_res = res;
            }
            assert!(
                res <= 2,
                "Init residual exceeded 2: L={}, p={}%, res={}",
                l,
                p_pct,
                res
            );

            // Check Buy YES and Buy NO post-swap residual (strictly pool-favoring F <= 0, within 3 micro-units on $1M pools)
            let trade = l / 50;
            if let Ok(q) = quote_buy_yes(x, y, l, trade) {
                let r = invariant_residual_e6(q.x_new_e6, q.y_new_e6, l).unwrap();
                assert!(r <= 0 && r >= -3, "Buy YES residual out of [-3, 0]: {}", r);
            }
            if let Ok(q) = quote_buy_no(x, y, l, trade) {
                let r = invariant_residual_e6(q.x_new_e6, q.y_new_e6, l).unwrap();
                assert!(r <= 0 && r >= -3, "Buy NO residual out of [-3, 0]: {}", r);
            }
        }
    }
    println!("[INVARIANT] Max |f(x, y; L)| residual across $100..$1M pools = {} micro-units", max_res);
}

// ============================================================================
// TEST 3: 1,200+ Randomized Buy/Sell Fuzz Test — Zero Pool Drain & Solvency
// ============================================================================

#[test]
fn test_fuzz_1200_randomized_swaps_solvency_and_no_drain() {
    let mut rng: u64 = 0xDEAD_BEEF_CAFE_BABE;
    let mut next_u64 = || -> u64 {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        rng
    };

    // Part A: Zero-fee immediate round-trip Buy -> Sell NEVER profits (even by 1 micro-unit!)
    let l0: u64 = 50_000_000_000; // $50k L
    let (mut x, mut y) = reserves_from_z_l(0, l0).unwrap();
    let mut roundtrips_checked = 0usize;
    for _ in 0..400 {
        let amt = 10_000 + (next_u64() % 2_000_000_000); // $0.01 .. $2,000
        let buy_yes = (next_u64() & 1) == 0;
        if buy_yes {
            if let Ok(qb) = quote_buy_yes(x, y, l0, amt) {
                if let Ok(qs) = quote_sell_yes(qb.x_new_e6, qb.y_new_e6, l0, qb.amount_out_e6) {
                    assert!(
                        qs.amount_out_e6 <= amt,
                        "ZERO-FEE ROUND-TRIP EXPLOIT (YES): spent={}, got={}",
                        amt,
                        qs.amount_out_e6
                    );
                    roundtrips_checked += 1;
                }
                // Advance pool state 50% of the time to test from diverse z points
                if (next_u64() & 1) == 0 {
                    x = qb.x_new_e6;
                    y = qb.y_new_e6;
                }
            }
        } else if let Ok(qb) = quote_buy_no(x, y, l0, amt) {
            if let Ok(qs) = quote_sell_no(qb.x_new_e6, qb.y_new_e6, l0, qb.amount_out_e6) {
                assert!(
                    qs.amount_out_e6 <= amt,
                    "ZERO-FEE ROUND-TRIP EXPLOIT (NO): spent={}, got={}",
                    amt,
                    qs.amount_out_e6
                );
                roundtrips_checked += 1;
            }
            if (next_u64() & 1) == 0 {
                x = qb.x_new_e6;
                y = qb.y_new_e6;
            }
        }
    }
    assert!(roundtrips_checked >= 300);

    // Part B: 1,200-step randomized stateful market simulation with 20bps fees + dynamic L(t) decay
    let open_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = open_ts + 7 * 86_400;
    let init_l0: u64 = 100_000_000_000; // $100k
    let z0 = inv_cdf_e9(600_000_000).unwrap(); // P=0.60
    let (x0, y0) = reserves_from_z_l(z0, init_l0).unwrap();
    let deposit = x0.max(y0);

    let mut market = Market {
        tag: TAG_MARKET,
        market_id: 0,
        authority: [1u8; 32],
        symbol: pad_bytes("FUZZ-MKT"),
        question: pad_bytes("Fuzz solvency test"),
        asset_code: 0,
        strike_price_e6: 165_000_000,
        open_ts,
        expiry_ts,
        min_tau_secs: 3600,
        l0_e6: init_l0,
        l_active_e6: init_l0,
        x_yes_e6: x0,
        y_no_e6: y0,
        sheltered_usdc_e6: 0,
        sheltered_yes_e6: deposit - x0,
        sheltered_no_e6: deposit - y0,
        total_lp_shares: deposit,
        vault_usdc_e6: deposit,
        cumulative_volume_e6: 0,
        cumulative_fees_e6: 0,
        last_prob_e9: 600_000_000,
        long_oi_e6: 0,
        short_oi_e6: 0,
        cum_funding_e9: 0,
        last_funding_ts: open_ts,
        oracle_spot_e6: 165_000_000,
        oracle_fair_prob_e9: 600_000_000,
        oracle_updated_ts: open_ts,
        status: STATUS_ACTIVE,
        bump: 255,
    };

    let mut user_yes: u64 = 0;
    let mut user_no: u64 = 0;
    let mut executed = 0usize;

    for step in 0..1200 {
        // Advance time steadily to trigger dynamic L(t) decay throughout trading
        let now_ts = open_ts + ((step as i64) * 7 * 86_400) / 1300;
        sync_dynamic_liquidity(&mut market, now_ts).unwrap();

        let op = next_u64() % 4;
        let max_trade = (market.l_active_e6 / 15).max(100_000);
        let amt = 50_000 + (next_u64() % max_trade);

        match op {
            0 => {
                // Buy YES (20 bps fee, 80% LP / 20% protocol)
                let fee = (amt as u128 * 20).div_ceil(10_000) as u64;
                let proto = (fee as u128 * 20 / 100) as u64;
                let lp_fee = fee - proto;
                let net_in = amt - fee;
                if let Ok(q) = quote_buy_yes(market.x_yes_e6, market.y_no_e6, market.l_active_e6, net_in) {
                    market.x_yes_e6 = q.x_new_e6;
                    market.y_no_e6 = q.y_new_e6;
                    market.vault_usdc_e6 += net_in + lp_fee;
                    market.sheltered_usdc_e6 += lp_fee;
                    user_yes += q.amount_out_e6;
                    executed += 1;
                }
            }
            1 => {
                // Buy NO
                let fee = (amt as u128 * 20).div_ceil(10_000) as u64;
                let proto = (fee as u128 * 20 / 100) as u64;
                let lp_fee = fee - proto;
                let net_in = amt - fee;
                if let Ok(q) = quote_buy_no(market.x_yes_e6, market.y_no_e6, market.l_active_e6, net_in) {
                    market.x_yes_e6 = q.x_new_e6;
                    market.y_no_e6 = q.y_new_e6;
                    market.vault_usdc_e6 += net_in + lp_fee;
                    market.sheltered_usdc_e6 += lp_fee;
                    user_no += q.amount_out_e6;
                    executed += 1;
                }
            }
            2 if user_yes > 10_000 => {
                // Sell YES
                let sell_amt = 10_000 + (next_u64() % (user_yes / 2 + 1));
                if let Ok(q) = quote_sell_yes(market.x_yes_e6, market.y_no_e6, market.l_active_e6, sell_amt) {
                    let gross = q.amount_out_e6;
                    let fee = (gross as u128 * 20).div_ceil(10_000) as u64;
                    let proto = (fee as u128 * 20 / 100) as u64;
                    let lp_fee = fee - proto;
                    let net_usdc = gross - fee;
                    market.x_yes_e6 = q.x_new_e6;
                    market.y_no_e6 = q.y_new_e6;
                    market.vault_usdc_e6 -= net_usdc + proto;
                    market.sheltered_usdc_e6 += lp_fee;
                    user_yes -= sell_amt;
                    executed += 1;
                }
            }
            3 if user_no > 10_000 => {
                // Sell NO
                let sell_amt = 10_000 + (next_u64() % (user_no / 2 + 1));
                if let Ok(q) = quote_sell_no(market.x_yes_e6, market.y_no_e6, market.l_active_e6, sell_amt) {
                    let gross = q.amount_out_e6;
                    let fee = (gross as u128 * 20).div_ceil(10_000) as u64;
                    let proto = (fee as u128 * 20 / 100) as u64;
                    let lp_fee = fee - proto;
                    let net_usdc = gross - fee;
                    market.x_yes_e6 = q.x_new_e6;
                    market.y_no_e6 = q.y_new_e6;
                    market.vault_usdc_e6 -= net_usdc + proto;
                    market.sheltered_usdc_e6 += lp_fee;
                    user_no -= sell_amt;
                    executed += 1;
                }
            }
            _ => {}
        }

        // EXACT BALANCE SHEET CONSERVATION ASSERTION ON EVERY SINGLE STEP!
        let total_yes = market.x_yes_e6 + market.sheltered_yes_e6 + user_yes;
        let total_no = market.y_no_e6 + market.sheltered_no_e6 + user_no;
        assert_eq!(
            market.vault_usdc_e6,
            market.sheltered_usdc_e6 + total_yes,
            "YES conservation broken at step {}",
            step
        );
        assert_eq!(
            market.vault_usdc_e6,
            market.sheltered_usdc_e6 + total_no,
            "NO conservation broken at step {}",
            step
        );

        let z_now = z_from_reserves(market.x_yes_e6, market.y_no_e6, market.l_active_e6).unwrap();
        assert!(z_now.abs() <= Z_MAX_E9 + 2);
    }

    println!(
        "[FUZZ] {} zero-fee round-trips (0 exploits) + {} stateful swaps w/ L(t) decay (0 micro-unit drift!)",
        roundtrips_checked, executed
    );
    assert!(executed >= 900);
}

// ============================================================================
// TEST 4: Quantitative LVR Benchmark — Dynamic pm-AMM vs Static pm-AMM vs CPMM
// ============================================================================

#[test]
fn test_lvr_benchmark_dynamic_vs_static_vs_cpmm() {
    // Compare LP Loss-Versus-Rebalancing (LVR) across 200 GBM binary-option paths to expiry
    // (T = 7 days, 168 hourly steps, sigma = 80% annualized, initial S0 = K = 100 -> P0 = 0.50).
    // All 3 AMMs start with IDENTICAL initial pool value V_0 = L_0 * phi(0) at P_0 = 0.50!
    let l0: f64 = 100_000.0;
    let v0: f64 = l0 * ref_phi_f64(0.0); // ~$39,894.23 initial portfolio value at P=0.50
    let k_cpmm: f64 = v0 * v0; // CPMM reserves x = y = V_0 at P=0.50 => value = 0.5*x + 0.5*y = V_0!

    let n_paths: usize = 200;
    let steps: usize = 168; // 7 days hourly
    let t_years: f64 = 7.0 / 365.0;
    let dt: f64 = t_years / (steps as f64);
    let sigma: f64 = 0.80;
    let sqrt_dt = dt.sqrt();

    let mut rng: u64 = 0x1337_501A_4A00_2026;
    let mut next_uniform = || -> f64 {
        rng = rng.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        let u = ((rng >> 11) as f64) / ((1u64 << 53) as f64);
        u.clamp(1e-12, 1.0 - 1e-12)
    };
    let mut next_normal = || -> f64 {
        let u1 = next_uniform();
        let u2 = next_uniform();
        (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()
    };

    let mut sum_lvr_dyn = 0.0;
    let mut sum_lvr_stat = 0.0;
    let mut sum_lvr_cpmm = 0.0;

    let open_ts: i64 = 0;
    let expiry_ts: i64 = (steps as i64) * 3600;
    let min_tau: i64 = 3600;

    for _ in 0..n_paths {
        let mut s: f64 = 100.0;
        let strike: f64 = 100.0;

        // Track reserves (x YES, y NO, cash) for each AMM
        // 1. Dynamic pm-AMM (using exact on-chain compute_dynamic_l_target!)
        let mut d_l = l0;
        let mut d_x = v0;
        let mut d_y = v0;
        let mut d_cash = 0.0;
        let mut d_sh_yes = 0.0;
        let mut d_sh_no = 0.0;

        // 2. Static pm-AMM (constant L = L_0)
        let mut s_x = v0;
        let mut s_y = v0;

        // 3. Standard CPMM (x * y = k_cpmm)
        let mut c_x = v0;
        let mut c_y = v0;

        let mut lvr_d = 0.0;
        let mut lvr_s = 0.0;
        let mut lvr_c = 0.0;

        for step in 1..=steps {
            let z_rand = next_normal();
            s *= (-0.5 * sigma * sigma * dt + sigma * sqrt_dt * z_rand).exp();
            let tau_years = ((steps - step) as f64) * dt;

            let p_true = if step == steps {
                if s >= strike { 0.999 } else { 0.001 }
            } else {
                let d2 = ((s / strike).ln() - 0.5 * sigma * sigma * tau_years)
                    / (sigma * tau_years.sqrt());
                ref_cdf_f64(d2).clamp(0.001, 0.999)
            };

            let z_true = (inv_cdf_e9((p_true * 1e9) as u64).unwrap() as f64) / 1e9;
            let phi_z = ref_phi_f64(z_true);

            // Step A: Dynamic pm-AMM decays L(t) at constant z_prev BEFORE arbitrage arrives
            let now_ts = (step as i64) * 3600;
            let l_target_e6 = compute_dynamic_l_target(
                (l0 * 1e6) as u64,
                open_ts,
                expiry_ts,
                min_tau,
                now_ts,
            )
            .unwrap();
            let l_new = (l_target_e6 as f64) / 1e6;
            if l_new < d_l {
                let alpha = l_new / d_l;
                let dx = d_x * (1.0 - alpha);
                let dy = d_y * (1.0 - alpha);
                let matched = dx.min(dy);
                d_cash += matched;
                d_sh_yes += dx - matched;
                d_sh_no += dy - matched;
                d_x *= alpha;
                d_y *= alpha;
                d_l = l_new;
            }

            // Step B: Arbitrageur rebalances each AMM from p_prev -> p_true, extracting instantaneous LVR!
            // LVR at step = (mark-to-market value of old reserves at p_true) - (mark-to-market value of new reserves at p_true)
            // Dynamic pm-AMM active pool rebalance:
            let d_val_before = p_true * d_x + (1.0 - p_true) * d_y;
            let d_x_new = d_l * (phi_z - z_true * (1.0 - p_true));
            let d_y_new = d_l * (phi_z + z_true * p_true);
            let d_val_after = p_true * d_x_new + (1.0 - p_true) * d_y_new;
            lvr_d += (d_val_before - d_val_after).max(0.0);
            d_x = d_x_new;
            d_y = d_y_new;

            // Static pm-AMM rebalance:
            let s_val_before = p_true * s_x + (1.0 - p_true) * s_y;
            let s_x_new = l0 * (phi_z - z_true * (1.0 - p_true));
            let s_y_new = l0 * (phi_z + z_true * p_true);
            let s_val_after = p_true * s_x_new + (1.0 - p_true) * s_y_new;
            lvr_s += (s_val_before - s_val_after).max(0.0);
            s_x = s_x_new;
            s_y = s_y_new;

            // CPMM (x * y = k) rebalance: P = y / (x + y) => y/x = P/(1-P)
            // x_new = sqrt(k * (1-P)/P), y_new = sqrt(k * P/(1-P))
            let c_val_before = p_true * c_x + (1.0 - p_true) * c_y;
            let c_x_new = (k_cpmm * (1.0 - p_true) / p_true).sqrt();
            let c_y_new = (k_cpmm * p_true / (1.0 - p_true)).sqrt();
            let c_val_after = p_true * c_x_new + (1.0 - p_true) * c_y_new;
            lvr_c += (c_val_before - c_val_after).max(0.0);
            c_x = c_x_new;
            c_y = c_y_new;

            let _ = (d_cash, d_sh_yes, d_sh_no);
        }

        sum_lvr_dyn += lvr_d;
        sum_lvr_stat += lvr_s;
        sum_lvr_cpmm += lvr_c;
    }

    let avg_dyn = sum_lvr_dyn / (n_paths as f64);
    let avg_stat = sum_lvr_stat / (n_paths as f64);
    let avg_cpmm = sum_lvr_cpmm / (n_paths as f64);
    let red_vs_static = (1.0 - avg_dyn / avg_stat) * 100.0;
    let red_vs_cpmm = (1.0 - avg_dyn / avg_cpmm) * 100.0;

    println!("==================================================================");
    println!("[LVR BENCHMARK] 200 GBM paths, T=7d, sigma=80%, V0=${:.2}", v0);
    println!("  Dynamic pm-AMM (PulsePM L0*sqrt(tau/T)): avg LVR = ${:.2} ({:.2}% of V0)", avg_dyn, avg_dyn / v0 * 100.0);
    println!("  Static  pm-AMM (constant L0):            avg LVR = ${:.2} ({:.2}% of V0)", avg_stat, avg_stat / v0 * 100.0);
    println!("  Standard CPMM  (x * y = k):              avg LVR = ${:.2} ({:.2}% of V0)", avg_cpmm, avg_cpmm / v0 * 100.0);
    println!("  --> Dynamic pm-AMM LVR reduction vs Static pm-AMM: {:.2}%", red_vs_static);
    println!("  --> Dynamic pm-AMM LVR reduction vs Standard CPMM: {:.2}%", red_vs_cpmm);
    println!("==================================================================");

    assert!(red_vs_static > 35.0, "Expected >35% LVR reduction vs static pm-AMM, got {:.2}%", red_vs_static);
    assert!(red_vs_cpmm > 40.0, "Expected >40% LVR reduction vs CPMM, got {:.2}%", red_vs_cpmm);
}

// ============================================================================
// TEST 5: Full End-to-End Lifecycle Across ALL 12 Instructions (Tags 0..11)
// ============================================================================

#[test]
fn test_e2e_all_12_instructions_and_liquidation_lifecycle() {
    let _guard = RUNTIME_LOCK.lock().unwrap();
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 10 * 86_400; // 10 days
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(1);
    let trader_a = bank.create_funded_wallet(2);
    let trader_b = bank.create_funded_wallet(3);
    let lp_c = bank.create_funded_wallet(4);
    let whale = bank.create_funded_wallet(5);
    let keeper = bank.create_funded_wallet(6);

    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (admin_user, _) = UserAccount::pda(&pid, &admin);
    let (a_user, _) = UserAccount::pda(&pid, &trader_a);
    let (b_user, _) = UserAccount::pda(&pid, &trader_b);
    let (c_user, _) = UserAccount::pda(&pid, &lp_c);
    let (w_user, _) = UserAccount::pda(&pid, &whale);
    let (k_user, _) = UserAccount::pda(&pid, &keeper);
    let (market_pda, _) = Market::pda(&pid, 0);

    // [Tag 0] InitConfig
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::InitConfig {
            swap_fee_bps: 20,
            perp_fee_bps: 10,
            max_leverage_x: 5,
            maintenance_margin_bps: 800,
            liquidation_bounty_bps: 250,
        },
    )
    .unwrap();
    let cfg = bank.get_config();
    assert_eq!(cfg.tag, TAG_CONFIG);
    assert_eq!(cfg.insurance_vault_usdc, INITIAL_INSURANCE_RESERVE_E6);
    assert_eq!(cfg.max_leverage_x, 5);

    // [Tag 1] InitAndFaucet for all participants
    for &(wallet, upda, calls) in &[
        (admin, admin_user, 2),
        (trader_a, a_user, 1),
        (trader_b, b_user, 1),
        (lp_c, c_user, 1),
        (whale, w_user, 3),
    ] {
        for _ in 0..calls {
            bank.execute(
                &[
                    (wallet, true, true),
                    (upda, false, true),
                    (system_program::ID, false, false),
                ],
                &PulseInstruction::InitAndFaucet {
                    amount_e6: 10_000_000_000, // 10,000 USDC
                },
            )
            .unwrap();
        }
    }
    assert_eq!(bank.get_user(&admin).usdc_balance, 20_000_000_000);

    // [Tag 2] CreateMarket (market_id = 0, L0 = $10,000, initial_prob = 0.55)
    let (admin_spot, _) = SpotPosition::pda(&pid, &market_pda, &admin);
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (admin_user, false, true),
            (market_pda, false, true),
            (admin_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::CreateMarket {
            market_id: 0,
            symbol: pad_bytes("SOL-165-DEC15"),
            question: pad_bytes("Will SOL trade >= $165.00 on Dec 15, 2026?"),
            asset_code: 0,
            strike_price_e6: 165_000_000,
            expiry_ts,
            min_tau_secs: 3600,
            initial_l0_e6: 10_000_000_000, // $10,000 L0
            initial_prob_e9: 550_000_000,  // 55%
        },
    )
    .unwrap();
    let m0 = bank.get_market(0);
    assert_eq!(m0.tag, TAG_MARKET);
    assert_eq!(m0.last_prob_e9, 550_000_000);
    assert_eq!(m0.vault_usdc_e6, m0.x_yes_e6.max(m0.y_no_e6));
    assert_eq!(m0.x_yes_e6 + m0.sheltered_yes_e6, m0.vault_usdc_e6);
    assert_eq!(m0.y_no_e6 + m0.sheltered_no_e6, m0.vault_usdc_e6);

    // [Tag 4] AddLiquidity by LP C ($2,000)
    let (c_spot, _) = SpotPosition::pda(&pid, &market_pda, &lp_c);
    bank.execute(
        &[
            (lp_c, true, true),
            (c_user, false, true),
            (market_pda, false, true),
            (c_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::AddLiquidity {
            usdc_amount_e6: 2_000_000_000,
            min_lp_shares: 1,
        },
    )
    .unwrap();
    let lp_c_pos = bank.get_spot(0, &lp_c);
    assert!(lp_c_pos.lp_shares > 0);
    assert_eq!(bank.get_market(0).last_prob_e9, 550_000_000); // zero price impact!

    // [Tag 3] SwapSpot: Trader A buys $500 YES, then sells 100 YES shares
    let (a_spot, _) = SpotPosition::pda(&pid, &market_pda, &trader_a);
    bank.execute(
        &[
            (trader_a, true, true),
            (config_pda, false, true),
            (a_user, false, true),
            (market_pda, false, true),
            (a_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 500_000_000,
            min_amount_out_e6: 500_000_000,
        },
    )
    .unwrap();
    let prob_after_buy = bank.get_market(0).last_prob_e9;
    assert!(prob_after_buy > 550_000_000);
    let a_yes = bank.get_spot(0, &trader_a).yes_shares_e6;
    assert!(a_yes > 500_000_000);

    // Sell 100 YES shares back via O(1) closed form
    bank.execute(
        &[
            (trader_a, true, true),
            (config_pda, false, true),
            (a_user, false, true),
            (market_pda, false, true),
            (a_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 0,
            outcome: OUTCOME_YES,
            amount_in_e6: 100_000_000,
            min_amount_out_e6: 40_000_000,
        },
    )
    .unwrap();

    // [Tag 6] OpenOrModifyPerp:
    // Trader A opens 5x Long YES ($100 collateral -> 500 contracts) and adds $100 more (total 1000 contracts)
    let (a_perp, _) = PerpPosition::pda(&pid, &market_pda, &trader_a);
    bank.execute(
        &[
            (trader_a, true, true),
            (config_pda, false, true),
            (a_user, false, true),
            (market_pda, false, true),
            (a_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 100_000_000,
            leverage_bps: 50_000, // 5.0x
        },
    )
    .unwrap();
    // Modify same-direction (add another $100 @ 5x -> $200 collateral, 1,000 contracts)
    bank.execute(
        &[
            (trader_a, true, true),
            (config_pda, false, true),
            (a_user, false, true),
            (market_pda, false, true),
            (a_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 100_000_000,
            leverage_bps: 50_000,
        },
    )
    .unwrap();
    let pa = bank.get_perp(0, &trader_a);
    assert_eq!(pa.is_open, 1);
    assert_eq!(pa.size_e6, 1_000_000_000);
    assert_eq!(pa.collateral_e6, 200_000_000);

    // Trader B opens 3x Short YES ($200 collateral -> 600 contracts)
    let (b_perp, _) = PerpPosition::pda(&pid, &market_pda, &trader_b);
    bank.execute(
        &[
            (trader_b, true, true),
            (config_pda, false, true),
            (b_user, false, true),
            (market_pda, false, true),
            (b_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 30_000, // 3.0x
        },
    )
    .unwrap();

    // [Tag 8] CrankFundingAndOracle after warping 24 hours forward
    let l_before_crank = bank.get_market(0).l_active_e6;
    bank.warp(86_400); // +24h
    bank.execute(
        &[(keeper, true, true), (market_pda, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 162_500_000,
            oracle_fair_prob_e9: 540_000_000,
        },
    )
    .unwrap();
    let m_cranked = bank.get_market(0);
    assert!(m_cranked.l_active_e6 < l_before_crank, "Dynamic L(t) must decay!");
    assert!(m_cranked.sheltered_usdc_e6 > 0, "LVR-sheltered USDC must grow!");
    assert!(m_cranked.cum_funding_e9 > 0, "Long OI > Short OI => positive funding index!");
    assert_eq!(m_cranked.oracle_spot_e6, 162_500_000);

    // Whale executes huge Buy NO swap driving probability DOWN by >14% (triggering Trader A's 5x Long liquidation!)
    let (w_spot, _) = SpotPosition::pda(&pid, &market_pda, &whale);
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_user, false, true),
            (market_pda, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_NO,
            amount_in_e6: 3_500_000_000, // $3,500 Buy NO
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    let m_crashed = bank.get_market(0);
    let (eq_a, _, _) = compute_perp_equity(
        &bank.get_perp(0, &trader_a),
        m_crashed.last_prob_e9,
        m_crashed.cum_funding_e9,
    )
    .unwrap();
    let maint_a = compute_maint_margin_e6(1_000_000_000, 800).unwrap();
    println!(
        "[E2E LIQ] Mark crashed to {:.4}, Trader A 5x Long equity=${:.2} < maint=${:.2}",
        m_crashed.last_prob_e9 as f64 / 1e9,
        eq_a as f64 / 1e6,
        maint_a as f64 / 1e6
    );
    assert!(eq_a < maint_a, "Trader A must be liquidatable after adverse swing");

    // [Tag 9] Permissionless LiquidatePerp by fresh Keeper K (auto-creates keeper_user_pda!)
    let ins_before_liq = bank.get_config().insurance_vault_usdc;
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_user, false, true),
            (market_pda, false, true),
            (a_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::LiquidatePerp,
    )
    .unwrap();
    let k_acct = bank.get_user(&keeper);
    assert_eq!(k_acct.total_liquidations, 1);
    assert!(k_acct.usdc_balance > 0, "Keeper must earn liquidation bounty!");
    let expected_bounty = (1_000_000_000u64 * 250 / 10_000).min((eq_a.max(0) as u64) / 2);
    assert_eq!(k_acct.usdc_balance, expected_bounty);
    assert_eq!(
        bank.get_config().insurance_vault_usdc,
        ins_before_liq + (200_000_000 - expected_bounty)
    );
    assert_eq!(bank.get_perp(0, &trader_a).is_open, 0);
    assert_eq!(bank.get_market(0).long_oi_e6, 0);
    println!(
        "[E2E LIQ] Keeper earned ${:.2} bounty, residual swept to insurance vault!",
        k_acct.usdc_balance as f64 / 1e6
    );

    // [Tag 7] ClosePerp: Trader B closes profitable 3x Short YES!
    let b_bal_before = bank.get_user(&trader_b).usdc_balance;
    bank.execute(
        &[
            (trader_b, true, true),
            (config_pda, false, true),
            (b_user, false, true),
            (market_pda, false, true),
            (b_perp, false, true),
        ],
        &PulseInstruction::ClosePerp,
    )
    .unwrap();
    let b_bal_after = bank.get_user(&trader_b).usdc_balance;
    assert!(
        b_bal_after > b_bal_before + 200_000_000,
        "Short trader B should realize net profit!"
    );
    assert_eq!(bank.get_perp(0, &trader_b).is_open, 0);

    // Open one fresh 2x Long perp for Whale so ClaimSettled also exercises post-resolution perp settlement!
    let (w_perp, _) = PerpPosition::pda(&pid, &market_pda, &whale);
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_user, false, true),
            (market_pda, false, true),
            (w_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 500_000_000,
            leverage_bps: 20_000, // 2x -> 1000 contracts
        },
    )
    .unwrap();

    // [Tag 5] RemoveLiquidity: LP C removes 50% of their LP shares
    let c_lp_half = bank.get_spot(0, &lp_c).lp_shares / 2;
    let c_bal_before = bank.get_user(&lp_c).usdc_balance;
    bank.execute(
        &[
            (lp_c, true, true),
            (c_user, false, true),
            (market_pda, false, true),
            (c_spot, false, true),
        ],
        &PulseInstruction::RemoveLiquidity {
            lp_shares_burn: c_lp_half,
            min_usdc_out_e6: 1,
        },
    )
    .unwrap();
    assert!(bank.get_user(&lp_c).usdc_balance > c_bal_before);

    // [Tag 10] ResolveMarket -> ResolvedYes (1)
    bank.execute(
        &[(admin, true, true), (market_pda, false, true)],
        &PulseInstruction::ResolveMarket {
            outcome: STATUS_RESOLVED_YES,
            settled_spot_e6: 172_500_000,
        },
    )
    .unwrap();
    assert_eq!(bank.get_market(0).status, STATUS_RESOLVED_YES);
    assert_eq!(bank.get_market(0).last_prob_e9, 1_000_000_000);

    // [Tag 11] ClaimSettled for ALL participants (admin LP, LP C, Trader A spot, Whale spot + winning Long perp)
    for &(wallet, upda, spda, ppda_opt) in &[
        (admin, admin_user, admin_spot, None),
        (lp_c, c_user, c_spot, None),
        (trader_a, a_user, a_spot, Some(a_perp)),
        (whale, w_user, w_spot, Some(w_perp)),
    ] {
        let mut metas = vec![
            (wallet, true, true),
            (config_pda, false, true),
            (upda, false, true),
            (market_pda, false, true),
            (spda, false, true),
        ];
        if let Some(pp) = ppda_opt {
            metas.push((pp, false, true));
        }
        bank.execute(&metas, &PulseInstruction::ClaimSettled).unwrap();
    }

    // VERIFY 100% EXACT DOLLAR-FOR-DOLLAR SOLVENCY: vault_usdc_e6 == 0, total_lp_shares == 0!
    let m_final = bank.get_market(0);
    assert_eq!(m_final.total_lp_shares, 0);
    assert_eq!(
        m_final.vault_usdc_e6, 0,
        "Zero stuck dust — exact 100% vault solvency after all claims!"
    );
    assert_eq!(bank.get_perp(0, &whale).is_open, 0);
    println!("[E2E] ALL 12 instructions passed! Final vault_usdc_e6 = 0 (100% exact solvency!)");
}

// ============================================================================
// TEST 6: Negative Security Invariants (Auth, PDA, Slippage, Leverage, State)
// ============================================================================

#[test]
fn test_negative_security_invariants() {
    let _guard = RUNTIME_LOCK.lock().unwrap();
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 7 * 86_400;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(10);
    let attacker = bank.create_funded_wallet(11);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (admin_user, _) = UserAccount::pda(&pid, &admin);
    let (att_user, _) = UserAccount::pda(&pid, &attacker);
    let (market_pda, _) = Market::pda(&pid, 0);
    let (admin_spot, _) = SpotPosition::pda(&pid, &market_pda, &admin);
    let (att_spot, _) = SpotPosition::pda(&pid, &market_pda, &attacker);
    let (att_perp, _) = PerpPosition::pda(&pid, &market_pda, &attacker);

    // 1. Missing signer rejected
    let err = bank
        .execute(
            &[
                (admin, false, true), // NOT signer!
                (config_pda, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::InitConfig {
                swap_fee_bps: 20,
                perp_fee_bps: 10,
                max_leverage_x: 5,
                maintenance_margin_bps: 800,
                liquidation_bounty_bps: 250,
            },
        )
        .unwrap_err();
    assert_eq!(err, PulseError::MissingRequiredSigner.into());

    // 2. Wrong PDA rejected
    let fake_pda = Pubkey::new_from_array([0xAA; 32]);
    let err = bank
        .execute(
            &[
                (admin, true, true),
                (fake_pda, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::InitConfig {
                swap_fee_bps: 20,
                perp_fee_bps: 10,
                max_leverage_x: 5,
                maintenance_margin_bps: 800,
                liquidation_bounty_bps: 250,
            },
        )
        .unwrap_err();
    assert_eq!(err, PulseError::InvalidPda.into());

    // Valid InitConfig
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::InitConfig {
            swap_fee_bps: 20,
            perp_fee_bps: 10,
            max_leverage_x: 5,
            maintenance_margin_bps: 800,
            liquidation_bounty_bps: 250,
        },
    )
    .unwrap();

    // 3. Re-init config rejected
    let err = bank
        .execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::InitConfig {
                swap_fee_bps: 20,
                perp_fee_bps: 10,
                max_leverage_x: 5,
                maintenance_margin_bps: 800,
                liquidation_bounty_bps: 250,
            },
        )
        .unwrap_err();
    assert_eq!(err, PulseError::AccountAlreadyInitialized.into());

    // 4. Faucet over 10,000 USDC limit rejected
    let err = bank
        .execute(
            &[
                (attacker, true, true),
                (att_user, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::InitAndFaucet {
                amount_e6: 10_000_000_001,
            },
        )
        .unwrap_err();
    assert_eq!(err, PulseError::FaucetLimitExceeded.into());

    // Fund admin & attacker legitimately and create market 0
    for &(w, u) in &[(admin, admin_user), (attacker, att_user)] {
        bank.execute(
            &[(w, true, true), (u, false, true), (system_program::ID, false, false)],
            &PulseInstruction::InitAndFaucet { amount_e6: 10_000_000_000 },
        )
        .unwrap();
    }
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (admin_user, false, true),
            (market_pda, false, true),
            (admin_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::CreateMarket {
            market_id: 0,
            symbol: pad_bytes("SEC-TEST"),
            question: pad_bytes("Security test market"),
            asset_code: 1,
            strike_price_e6: 105_000_000_000,
            expiry_ts,
            min_tau_secs: 3600,
            initial_l0_e6: 5_000_000_000,
            initial_prob_e9: 500_000_000,
        },
    )
    .unwrap();

    // 5. Slippage violation rejected
    let err = bank
        .execute(
            &[
                (attacker, true, true),
                (config_pda, false, true),
                (att_user, false, true),
                (market_pda, false, true),
                (att_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::SwapSpot {
                is_buy: 1,
                outcome: OUTCOME_YES,
                amount_in_e6: 100_000_000,
                min_amount_out_e6: 999_000_000, // impossible output!
            },
        )
        .unwrap_err();
    assert_eq!(err, PulseError::SlippageExceeded.into());

    // 6. Over-leverage (> 5x = 50_001 bps) and under-leverage (< 1x) rejected
    for &bad_lev in &[50_001u32, 9_999u32] {
        let err = bank
            .execute(
                &[
                    (attacker, true, true),
                    (config_pda, false, true),
                    (att_user, false, true),
                    (market_pda, false, true),
                    (att_perp, false, true),
                    (system_program::ID, false, false),
                ],
                &PulseInstruction::OpenOrModifyPerp {
                    direction: DIR_LONG_YES,
                    collateral_e6: 100_000_000,
                    leverage_bps: bad_lev,
                },
            )
            .unwrap_err();
        assert_eq!(err, PulseError::InvalidLeverage.into());
    }

    // Open healthy 5x Long perp
    bank.execute(
        &[
            (attacker, true, true),
            (config_pda, false, true),
            (att_user, false, true),
            (market_pda, false, true),
            (att_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 100_000_000,
            leverage_bps: 50_000,
        },
    )
    .unwrap();

    // 7. Liquidating healthy position rejected
    let err = bank
        .execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (admin_user, false, true),
                (market_pda, false, true),
                (att_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::LiquidatePerp,
        )
        .unwrap_err();
    assert_eq!(err, PulseError::PositionHealthy.into());

    // 8. Unauthorized non-authority ResolveMarket rejected
    let err = bank
        .execute(
            &[(attacker, true, true), (market_pda, false, true)],
            &PulseInstruction::ResolveMarket {
                outcome: STATUS_RESOLVED_NO,
                settled_spot_e6: 90_000_000_000,
            },
        )
        .unwrap_err();
    assert_eq!(err, PulseError::Unauthorized.into());

    // 9. Claiming before resolution rejected
    let err = bank
        .execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (admin_user, false, true),
                (market_pda, false, true),
                (admin_spot, false, true),
            ],
            &PulseInstruction::ClaimSettled,
        )
        .unwrap_err();
    assert_eq!(err, PulseError::MarketNotResolved.into());

    // Resolve properly as authority
    bank.execute(
        &[(admin, true, true), (market_pda, false, true)],
        &PulseInstruction::ResolveMarket {
            outcome: STATUS_RESOLVED_NO,
            settled_spot_e6: 95_000_000_000,
        },
    )
    .unwrap();

    // 10. Trading resolved market rejected
    let err = bank
        .execute(
            &[
                (attacker, true, true),
                (config_pda, false, true),
                (att_user, false, true),
                (market_pda, false, true),
                (att_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::SwapSpot {
                is_buy: 1,
                outcome: OUTCOME_NO,
                amount_in_e6: 100_000_000,
                min_amount_out_e6: 1,
            },
        )
        .unwrap_err();
    assert_eq!(err, PulseError::MarketNotActive.into());

    // 11. Double-claim rejected
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (admin_user, false, true),
            (market_pda, false, true),
            (admin_spot, false, true),
        ],
        &PulseInstruction::ClaimSettled,
    )
    .unwrap();
    let err = bank
        .execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (admin_user, false, true),
                (market_pda, false, true),
                (admin_spot, false, true),
            ],
            &PulseInstruction::ClaimSettled,
        )
        .unwrap_err();
    assert_eq!(err, PulseError::NothingToClaim.into());

    println!("[SECURITY] All 11 negative security invariant checks passed!");
}

// ============================================================================
// TEST 7: Exact Borsh Byte Layouts & Export test_vectors.json for TS SDK
// ============================================================================

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s
}

#[test]
fn test_export_borsh_test_vectors_json() {
    let admin = [0x11u8; 32];
    let owner = [0x22u8; 32];
    let market_pk = [0x33u8; 32];

    let cfg = ProtocolConfig {
        tag: TAG_CONFIG,
        admin,
        market_count: 3,
        insurance_vault_usdc: INITIAL_INSURANCE_RESERVE_E6,
        swap_fee_bps: 20,
        perp_fee_bps: 10,
        max_leverage_x: 5,
        maintenance_margin_bps: 800,
        liquidation_bounty_bps: 250,
        bump: 254,
    };
    let cfg_bytes = borsh::to_vec(&cfg).unwrap();
    assert_eq!(cfg_bytes.len(), ProtocolConfig::LEN);
    assert_eq!(cfg_bytes.len(), 66);
    assert_eq!(&cfg_bytes[0..8], b"PPMCFG01");
    assert_eq!(&cfg_bytes[8..40], &admin);
    assert_eq!(u64::from_le_bytes(cfg_bytes[40..48].try_into().unwrap()), 3);
    assert_eq!(cfg_bytes[65], 254);

    let usr = UserAccount {
        tag: TAG_USER,
        owner,
        usdc_balance: 9_500_000_000,
        total_faucet_claimed: 10_000_000_000,
        total_trades: 7,
        total_liquidations: 2,
        bump: 253,
    };
    let usr_bytes = borsh::to_vec(&usr).unwrap();
    assert_eq!(usr_bytes.len(), UserAccount::LEN);
    assert_eq!(usr_bytes.len(), 73);
    assert_eq!(&usr_bytes[0..8], b"PPMUSR01");
    assert_eq!(usr_bytes[72], 253);

    let mkt = Market {
        tag: TAG_MARKET,
        market_id: 1,
        authority: admin,
        symbol: pad_bytes("SOL-165-DEC15"),
        question: pad_bytes("Will SOL trade >= $165.00 by Dec 15, 2026 00:00 UTC?"),
        asset_code: 0,
        strike_price_e6: 165_000_000,
        open_ts: 1_796_400_000,
        expiry_ts: 1_797_292_800,
        min_tau_secs: 3600,
        l0_e6: 10_000_000_000,
        l_active_e6: 9_123_456_789,
        x_yes_e6: 3_500_000_000,
        y_no_e6: 4_100_000_000,
        sheltered_usdc_e6: 500_000_000,
        sheltered_yes_e6: 120_000_000,
        sheltered_no_e6: 0,
        total_lp_shares: 4_200_000_000,
        vault_usdc_e6: 4_720_000_000,
        cumulative_volume_e6: 25_000_000_000,
        cumulative_fees_e6: 50_000_000,
        last_prob_e9: 526_213_000,
        long_oi_e6: 1_500_000_000,
        short_oi_e6: 900_000_000,
        cum_funding_e9: -123_456_789i128,
        last_funding_ts: 1_796_486_400,
        oracle_spot_e6: 158_420_000,
        oracle_fair_prob_e9: 520_000_000,
        oracle_updated_ts: 1_796_486_400,
        status: STATUS_ACTIVE,
        bump: 252,
    };
    let mkt_bytes = borsh::to_vec(&mkt).unwrap();
    assert_eq!(mkt_bytes.len(), Market::LEN);
    assert_eq!(mkt_bytes.len(), 355);
    assert_eq!(&mkt_bytes[0..8], b"PPMMKT01");
    assert_eq!(i128::from_le_bytes(mkt_bytes[305..321].try_into().unwrap()), -123_456_789i128);
    assert_eq!(mkt_bytes[353], STATUS_ACTIVE);
    assert_eq!(mkt_bytes[354], 252);

    let spt = SpotPosition {
        tag: TAG_SPOT,
        market: market_pk,
        owner,
        yes_shares_e6: 420_000_000,
        no_shares_e6: 150_000_000,
        lp_shares: 1_000_000_000,
        bump: 251,
    };
    let spt_bytes = borsh::to_vec(&spt).unwrap();
    assert_eq!(spt_bytes.len(), SpotPosition::LEN);
    assert_eq!(spt_bytes.len(), 97);
    assert_eq!(&spt_bytes[0..8], b"PPMSPT01");
    assert_eq!(spt_bytes[96], 251);

    let prp = PerpPosition {
        tag: TAG_PERP,
        market: market_pk,
        owner,
        is_open: 1,
        direction: DIR_LONG_YES,
        size_e6: 500_000_000,
        entry_prob_e9: 540_000_000,
        collateral_e6: 100_000_000,
        entry_cum_funding_e9: -42_000_000i128,
        opened_ts: 1_796_450_000,
        bump: 250,
    };
    let prp_bytes = borsh::to_vec(&prp).unwrap();
    assert_eq!(prp_bytes.len(), PerpPosition::LEN);
    assert_eq!(prp_bytes.len(), 123);
    assert_eq!(&prp_bytes[0..8], b"PPMPRP01");
    assert_eq!(i128::from_le_bytes(prp_bytes[98..114].try_into().unwrap()), -42_000_000i128);
    assert_eq!(prp_bytes[122], 250);

    // Encode all 12 instructions (tags 0..=11)
    let ix_samples: Vec<(&str, u8, PulseInstruction)> = vec![
        ("InitConfig", 0, PulseInstruction::InitConfig { swap_fee_bps: 20, perp_fee_bps: 10, max_leverage_x: 5, maintenance_margin_bps: 800, liquidation_bounty_bps: 250 }),
        ("InitAndFaucet", 1, PulseInstruction::InitAndFaucet { amount_e6: 10_000_000_000 }),
        ("CreateMarket", 2, PulseInstruction::CreateMarket {
            market_id: 0,
            symbol: pad_bytes("SOL-165-DEC15"),
            question: pad_bytes("Will SOL trade >= $165.00 by Dec 15, 2026 00:00 UTC?"),
            asset_code: 0,
            strike_price_e6: 165_000_000,
            expiry_ts: 1_797_292_800,
            min_tau_secs: 3600,
            initial_l0_e6: 10_000_000_000,
            initial_prob_e9: 550_000_000,
        }),
        ("SwapSpot", 3, PulseInstruction::SwapSpot { is_buy: 1, outcome: 0, amount_in_e6: 250_000_000, min_amount_out_e6: 200_000_000 }),
        ("AddLiquidity", 4, PulseInstruction::AddLiquidity { usdc_amount_e6: 1_000_000_000, min_lp_shares: 900_000_000 }),
        ("RemoveLiquidity", 5, PulseInstruction::RemoveLiquidity { lp_shares_burn: 500_000_000, min_usdc_out_e6: 400_000_000 }),
        ("OpenOrModifyPerp", 6, PulseInstruction::OpenOrModifyPerp { direction: 0, collateral_e6: 100_000_000, leverage_bps: 50_000 }),
        ("ClosePerp", 7, PulseInstruction::ClosePerp),
        ("CrankFundingAndOracle", 8, PulseInstruction::CrankFundingAndOracle { oracle_spot_e6: 158_420_000, oracle_fair_prob_e9: 520_000_000 }),
        ("LiquidatePerp", 9, PulseInstruction::LiquidatePerp),
        ("ResolveMarket", 10, PulseInstruction::ResolveMarket { outcome: 1, settled_spot_e6: 170_000_000 }),
        ("ClaimSettled", 11, PulseInstruction::ClaimSettled),
    ];

    let mut ix_json = serde_json::Map::new();
    for (name, expected_tag, ix) in ix_samples {
        let bytes = borsh::to_vec(&ix).unwrap();
        assert_eq!(bytes[0], expected_tag, "Instruction tag mismatch for {}", name);
        let decoded = PulseInstruction::unpack(&bytes).unwrap();
        assert_eq!(decoded, ix);
        ix_json.insert(
            name.to_string(),
            serde_json::json!({
                "tag": expected_tag,
                "len": bytes.len(),
                "hex": hex_encode(&bytes),
            }),
        );
    }

    let vectors = serde_json::json!({
        "spec_version": "1.0",
        "account_sizes": {
            "ProtocolConfig": ProtocolConfig::LEN,
            "UserAccount": UserAccount::LEN,
            "Market": Market::LEN,
            "SpotPosition": SpotPosition::LEN,
            "PerpPosition": PerpPosition::LEN,
        },
        "accounts": {
            "ProtocolConfig": {
                "tag": "PPMCFG01",
                "len": cfg_bytes.len(),
                "hex": hex_encode(&cfg_bytes),
                "fields": {
                    "admin_hex": hex_encode(&admin),
                    "market_count": cfg.market_count,
                    "insurance_vault_usdc": cfg.insurance_vault_usdc,
                    "swap_fee_bps": cfg.swap_fee_bps,
                    "perp_fee_bps": cfg.perp_fee_bps,
                    "max_leverage_x": cfg.max_leverage_x,
                    "maintenance_margin_bps": cfg.maintenance_margin_bps,
                    "liquidation_bounty_bps": cfg.liquidation_bounty_bps,
                    "bump": cfg.bump,
                }
            },
            "UserAccount": {
                "tag": "PPMUSR01",
                "len": usr_bytes.len(),
                "hex": hex_encode(&usr_bytes),
                "fields": {
                    "owner_hex": hex_encode(&owner),
                    "usdc_balance": usr.usdc_balance,
                    "total_faucet_claimed": usr.total_faucet_claimed,
                    "total_trades": usr.total_trades,
                    "total_liquidations": usr.total_liquidations,
                    "bump": usr.bump,
                }
            },
            "Market": {
                "tag": "PPMMKT01",
                "len": mkt_bytes.len(),
                "hex": hex_encode(&mkt_bytes),
                "fields": {
                    "market_id": mkt.market_id,
                    "authority_hex": hex_encode(&admin),
                    "symbol": "SOL-165-DEC15",
                    "question": "Will SOL trade >= $165.00 by Dec 15, 2026 00:00 UTC?",
                    "asset_code": mkt.asset_code,
                    "strike_price_e6": mkt.strike_price_e6,
                    "open_ts": mkt.open_ts,
                    "expiry_ts": mkt.expiry_ts,
                    "min_tau_secs": mkt.min_tau_secs,
                    "l0_e6": mkt.l0_e6,
                    "l_active_e6": mkt.l_active_e6,
                    "x_yes_e6": mkt.x_yes_e6,
                    "y_no_e6": mkt.y_no_e6,
                    "sheltered_usdc_e6": mkt.sheltered_usdc_e6,
                    "sheltered_yes_e6": mkt.sheltered_yes_e6,
                    "sheltered_no_e6": mkt.sheltered_no_e6,
                    "total_lp_shares": mkt.total_lp_shares,
                    "vault_usdc_e6": mkt.vault_usdc_e6,
                    "cumulative_volume_e6": mkt.cumulative_volume_e6,
                    "cumulative_fees_e6": mkt.cumulative_fees_e6,
                    "last_prob_e9": mkt.last_prob_e9,
                    "long_oi_e6": mkt.long_oi_e6,
                    "short_oi_e6": mkt.short_oi_e6,
                    "cum_funding_e9": mkt.cum_funding_e9.to_string(),
                    "last_funding_ts": mkt.last_funding_ts,
                    "oracle_spot_e6": mkt.oracle_spot_e6,
                    "oracle_fair_prob_e9": mkt.oracle_fair_prob_e9,
                    "oracle_updated_ts": mkt.oracle_updated_ts,
                    "status": mkt.status,
                    "bump": mkt.bump,
                }
            },
            "SpotPosition": {
                "tag": "PPMSPT01",
                "len": spt_bytes.len(),
                "hex": hex_encode(&spt_bytes),
                "fields": {
                    "market_hex": hex_encode(&market_pk),
                    "owner_hex": hex_encode(&owner),
                    "yes_shares_e6": spt.yes_shares_e6,
                    "no_shares_e6": spt.no_shares_e6,
                    "lp_shares": spt.lp_shares,
                    "bump": spt.bump,
                }
            },
            "PerpPosition": {
                "tag": "PPMPRP01",
                "len": prp_bytes.len(),
                "hex": hex_encode(&prp_bytes),
                "fields": {
                    "market_hex": hex_encode(&market_pk),
                    "owner_hex": hex_encode(&owner),
                    "is_open": prp.is_open,
                    "direction": prp.direction,
                    "size_e6": prp.size_e6,
                    "entry_prob_e9": prp.entry_prob_e9,
                    "collateral_e6": prp.collateral_e6,
                    "entry_cum_funding_e9": prp.entry_cum_funding_e9.to_string(),
                    "opened_ts": prp.opened_ts,
                    "bump": prp.bump,
                }
            },
        },
        "instructions": ix_json,
    });

    let out_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test_vectors.json");
    fs::write(&out_path, serde_json::to_string_pretty(&vectors).unwrap()).unwrap();
    println!("[VECTORS] Exported Borsh byte-layout vectors to {}", out_path.display());
}
