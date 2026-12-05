#![recursion_limit = "256"]

use std::{cell::RefCell, collections::HashMap, fs, path::PathBuf, sync::Mutex};

use borsh::BorshDeserialize;
use pulse_pm::{
    error::PulseError,
    events::{
        PerpEvent, ResolveEvent, SwapEvent, EVENT_KIND_PERP, EVENT_KIND_RESOLVE, EVENT_KIND_SWAP,
        EVENT_MAGIC, PERP_ACTION_OPEN,
    },
    instruction::PulseInstruction,
    pm_amm_math::{
        cdf_e9, compute_dynamic_l_target, compute_dynamic_swap_fee_bps, exp_neg_q40, inv_cdf_e9,
        invariant_residual_e6, phi_and_cdf_e9, phi_e9, quote_buy_no, quote_buy_yes, quote_sell_no,
        quote_sell_yes, reserves_from_z_l, z_from_reserves, FP_SCALE, LN2_Q40,
        MAX_DYNAMIC_SWAP_FEE_BPS, ONE_Q40, Z_MAX_E9,
    },
    processor::{
        compute_pending_sheltered_e6, credit_sheltered_usdc, process_instruction,
        sync_dynamic_liquidity,
    },
    pyth_oracle::{
        parse_price_update_v2_bytes, validate_settlement_window, PRICE_UPDATE_V2_DISC,
        PYTH_RECEIVER_PROGRAM_ID, VERIFICATION_LEVEL_FULL,
    },
    risk_engine::{
        compute_dual_fill_prob, compute_ewma_mark_prob, compute_perp_equity, is_adl_active,
        plan_active_liquidation, LiquidationPlan,
    },
    state::{
        Market, PerpPosition, ProtocolConfig, SpotPosition, UserAccount,
        DEFAULT_ADL_THRESHOLD_USDC, DEFAULT_LIQ_INS_PENALTY_BPS, DEFAULT_MAX_SKEW_INS_BPS,
        DEFAULT_TARGET_PARTIAL_MARGIN_BPS, DIR_LONG_YES, DIR_SHORT_YES, EMERGENCY_GRACE_SECS,
        INITIAL_INSURANCE_RESERVE_E6, OUTCOME_NO, OUTCOME_YES, STATUS_ACTIVE, STATUS_RESOLVED_NO,
        STATUS_RESOLVED_YES, TAG_CONFIG, TAG_MARKET, TAG_PERP, TAG_SPOT, TAG_USER,
    },
};
#[allow(deprecated)]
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
// High-Precision Reference Math (f64, test-only) & Canonical Pyth Feed IDs
// ============================================================================

const SOL_FEED_ID: [u8; 32] = [
    0xef, 0x0d, 0x8b, 0x6f, 0xda, 0x2c, 0xeb, 0xa4, 0x1d, 0xa1, 0x5d, 0x40, 0x95, 0xd1, 0xda, 0x39,
    0x2a, 0x0d, 0x2f, 0x8e, 0xd0, 0xc6, 0xc7, 0xbc, 0x0f, 0x4c, 0xfa, 0xc8, 0xc2, 0x80, 0xb5, 0x6d,
];
const BTC_FEED_ID: [u8; 32] = [
    0xe6, 0x2d, 0xf6, 0xc8, 0xb4, 0xa8, 0x5f, 0xe1, 0xa6, 0x7d, 0xb4, 0x4d, 0xc1, 0x2d, 0xe5, 0xdb,
    0x33, 0x0f, 0x7a, 0xc6, 0x6b, 0x72, 0xdc, 0x65, 0x8a, 0xfe, 0xdf, 0x0f, 0x4a, 0x41, 0x5b, 0x43,
];
const ETH_FEED_ID: [u8; 32] = [
    0xff, 0x61, 0x49, 0x1a, 0x93, 0x11, 0x12, 0xdd, 0xf1, 0xbd, 0x81, 0x47, 0xcd, 0x1b, 0x64, 0x13,
    0x75, 0xf7, 0x9f, 0x58, 0x25, 0x12, 0x6d, 0x66, 0x54, 0x80, 0x87, 0x46, 0x34, 0xfd, 0x0a, 0xce,
];

fn ref_phi_f64(z: f64) -> f64 {
    (-0.5 * z * z).exp() / (2.0 * std::f64::consts::PI).sqrt()
}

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

fn build_pyth_price_update_v2(
    feed_id: [u8; 32],
    verification_level: u8,
    price: i64,
    conf: u64,
    expo: i32,
    publish_time: i64,
    prev_publish_time: i64,
    posted_slot: u64,
) -> Vec<u8> {
    let mut buf = vec![0u8; 134]; // Exact live Devnet 134-byte account length (1 trailing pad byte)
    buf[0..8].copy_from_slice(&PRICE_UPDATE_V2_DISC);
    buf[8..40].copy_from_slice(&[0x77u8; 32]); // write_authority
    buf[40] = verification_level;
    buf[41..73].copy_from_slice(&feed_id);
    buf[73..81].copy_from_slice(&price.to_le_bytes());
    buf[81..89].copy_from_slice(&conf.to_le_bytes());
    buf[89..93].copy_from_slice(&expo.to_le_bytes());
    buf[93..101].copy_from_slice(&publish_time.to_le_bytes());
    buf[101..109].copy_from_slice(&prev_publish_time.to_le_bytes());
    buf[109..117].copy_from_slice(&price.to_le_bytes()); // ema_price
    buf[117..125].copy_from_slice(&conf.to_le_bytes()); // ema_conf
    buf[125..133].copy_from_slice(&posted_slot.to_le_bytes());
    buf[133] = 0x00;
    buf
}

fn pad_bytes<const N: usize>(s: &str) -> [u8; N] {
    let mut out = [0u8; N];
    let b = s.as_bytes();
    let len = b.len().min(N);
    out[..len].copy_from_slice(&b[..len]);
    out
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s
}

// ============================================================================
// Deterministic In-Memory Solana Runtime Harness (Captures sol_log_data Events)
// ============================================================================

static RUNTIME_LOCK: Mutex<()> = Mutex::new(());

thread_local! {
    static MOCK_CLOCK_TS: RefCell<i64> = const { RefCell::new(1_796_400_000) };
    static MOCK_PROGRAM_ID: RefCell<Pubkey> = const { RefCell::new(Pubkey::new_from_array([0u8; 32])) };
    static PENDING_OWNER_UPDATES: RefCell<HashMap<Pubkey, Pubkey>> = RefCell::new(HashMap::new());
    static CAPTURED_EVENTS: RefCell<Vec<Vec<u8>>> = const { RefCell::new(Vec::new()) };
}

struct TestSyscallStubs;

impl SyscallStubs for TestSyscallStubs {
    fn sol_log(&self, _message: &str) {}

    fn sol_log_data(&self, fields: &[&[u8]]) {
        CAPTURED_EVENTS.with(|ev| {
            let mut list = ev.borrow_mut();
            for f in fields {
                list.push(f.to_vec());
            }
        });
    }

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

        let mut derived_signers: Vec<Pubkey> = Vec::new();
        for seeds in signers_seeds {
            let derived = Pubkey::create_program_address(seeds, &prog_id)
                .map_err(|_| ProgramError::InvalidSeeds)?;
            derived_signers.push(derived);
        }

        match disc {
            0 => {
                let lamports = u64::from_le_bytes(instruction.data[4..12].try_into().unwrap());
                let space =
                    u64::from_le_bytes(instruction.data[12..20].try_into().unwrap()) as usize;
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

                let leaked: &'static mut [u8] = Box::leak(vec![0u8; space].into_boxed_slice());
                *to_info.data.borrow_mut() = leaked;

                PENDING_OWNER_UPDATES.with(|m| {
                    m.borrow_mut().insert(to_key, owner);
                });
                Ok(())
            }
            1 => {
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
                let space =
                    u64::from_le_bytes(instruction.data[4..12].try_into().unwrap()) as usize;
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
    events: Vec<Vec<u8>>,
}

impl TestBank {
    fn new(start_ts: i64) -> Self {
        let _ = set_syscall_stubs(Box::new(TestSyscallStubs));
        let program_id = Pubkey::new_from_array([
            0x50, 0x75, 0x6c, 0x73, 0x65, 0x50, 0x4d, 0x32, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66,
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
            events: Vec::new(),
        }
    }

    fn create_funded_wallet(&mut self, seed_byte: u8) -> Pubkey {
        let pk = Pubkey::new_from_array([seed_byte; 32]);
        self.accounts.insert(
            pk,
            StoredAccount {
                lamports: 100_000_000_000,
                data: vec![],
                owner: system_program::ID,
                executable: false,
            },
        );
        pk
    }

    fn put_account(&mut self, pk: Pubkey, owner: Pubkey, data: Vec<u8>) {
        self.accounts.insert(
            pk,
            StoredAccount {
                lamports: 10_000_000,
                data,
                owner,
                executable: false,
            },
        );
    }

    fn warp(&mut self, delta_secs: i64) {
        self.now_ts += delta_secs;
    }

    fn execute(&mut self, metas: &[(Pubkey, bool, bool)], ix: &PulseInstruction) -> ProgramResult {
        MOCK_CLOCK_TS.with(|c| *c.borrow_mut() = self.now_ts);
        MOCK_PROGRAM_ID.with(|p| *p.borrow_mut() = self.program_id);
        PENDING_OWNER_UPDATES.with(|m| m.borrow_mut().clear());
        CAPTURED_EVENTS.with(|ev| ev.borrow_mut().clear());

        let ix_data = borsh::to_vec(ix).unwrap();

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

        let mut infos: Vec<AccountInfo> = Vec::with_capacity(metas.len());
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
            CAPTURED_EVENTS.with(|ev| {
                self.events.extend(ev.borrow().iter().cloned());
            });
        }
        out
    }

    fn init_default_config(&mut self, admin: Pubkey, adl_threshold_usdc: u64) {
        let (config_pda, _) = ProtocolConfig::pda(&self.program_id);
        self.execute(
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
                liquidation_bounty_bps: 200,
                adl_threshold_usdc,
            },
        )
        .unwrap();
    }

    fn faucet(&mut self, wallet: Pubkey, calls: usize) {
        let (upda, _) = UserAccount::pda(&self.program_id, &wallet);
        for _ in 0..calls {
            self.execute(
                &[
                    (wallet, true, true),
                    (upda, false, true),
                    (system_program::ID, false, false),
                ],
                &PulseInstruction::InitAndFaucet {
                    amount_e6: 10_000_000_000,
                },
            )
            .unwrap();
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn create_market(
        &mut self,
        authority: Pubkey,
        market_id: u64,
        strike_price_e6: u64,
        expiry_ts: i64,
        initial_l0_e6: u64,
        initial_prob_e9: u64,
        pyth_feed_id: [u8; 32],
        ewma_half_life_secs: u32,
        max_mark_vel_e9_per_sec: u32,
        settlement_bounty_e6: u64,
    ) -> Pubkey {
        let pid = self.program_id;
        let (config_pda, _) = ProtocolConfig::pda(&pid);
        let (user_pda, _) = UserAccount::pda(&pid, &authority);
        let (market_pda, _) = Market::pda(&pid, market_id);
        let (spot_pda, _) = SpotPosition::pda(&pid, &market_pda, &authority);
        self.execute(
            &[
                (authority, true, true),
                (config_pda, false, true),
                (user_pda, false, true),
                (market_pda, false, true),
                (spot_pda, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::CreateMarket {
                market_id,
                symbol: pad_bytes("SOL-165-DEC15"),
                question: pad_bytes("Will SOL trade >= $165.00 by Dec 15, 2026?"),
                asset_code: 0,
                strike_price_e6,
                expiry_ts,
                min_tau_secs: 3600,
                initial_l0_e6,
                initial_prob_e9,
                pyth_feed_id,
                ewma_half_life_secs,
                max_mark_vel_e9_per_sec,
                settlement_bounty_e6,
            },
        )
        .unwrap();
        market_pda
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

// ============================================================================
// TEST 01: Q40 PDF/CDF Accuracy (< 1e-8) & exp_neg_q40 Precision
// ============================================================================

#[test]
fn test_01_math_phi_and_cdf_accuracy_and_monotonicity() {
    let mut max_phi_err: f64 = 0.0;
    let mut max_cdf_err: f64 = 0.0;
    let mut prev_cdf: i128 = -1;

    for i in -5000..=5000 {
        let z_e9 = (i as i128) * 1_000_000;
        let z_f64 = (i as f64) / 1000.0;

        let (phi_int, cdf_int) = phi_and_cdf_e9(z_e9);
        assert_eq!(phi_int, phi_e9(z_e9));
        assert_eq!(cdf_int, cdf_e9(z_e9));
        assert!(cdf_int >= prev_cdf);
        prev_cdf = cdf_int;

        let (_, cdf_neg) = phi_and_cdf_e9(-z_e9);
        assert_eq!(cdf_int + cdf_neg, FP_SCALE);

        let phi_err = ((phi_int as f64) / 1e9 - ref_phi_f64(z_f64)).abs();
        let cdf_err = ((cdf_int as f64) / 1e9 - ref_cdf_f64(z_f64)).abs();
        max_phi_err = max_phi_err.max(phi_err);
        max_cdf_err = max_cdf_err.max(cdf_err);
    }

    println!(
        "[TEST 01] max_phi_err={:.3e}, max_cdf_err={:.3e}",
        max_phi_err, max_cdf_err
    );
    assert!(max_phi_err < 1e-8);
    assert!(max_cdf_err < 1e-8);
    assert_eq!(cdf_e9(0), 500_000_000);

    // Check exp_neg_q40 accuracy against f64::exp(-u)
    let mut max_exp_err: f64 = 0.0;
    for k in 0..=200 {
        let u = (k as f64) * 0.1;
        let u_q40 = (u * (ONE_Q40 as f64)).round() as u128;
        let got = (exp_neg_q40(u_q40) as f64) / (ONE_Q40 as f64);
        let expected = (-u).exp();
        max_exp_err = max_exp_err.max((got - expected).abs());
    }
    assert!(max_exp_err < 1e-9, "exp_neg_q40 err too high: {}", max_exp_err);
    // Exact half-life check: exp(-ln(2)) == 0.5
    let half_got = exp_neg_q40(LN2_Q40);
    assert!(half_got.abs_diff(ONE_Q40 / 2) <= 2);

    for p_bps in (10..=9990).step_by(37) {
        let p_e9 = (p_bps as u64) * 100_000;
        let z = inv_cdf_e9(p_e9).unwrap();
        let p_back = cdf_e9(z) as u64;
        assert!(p_e9.abs_diff(p_back) <= 2);
    }
}

// ============================================================================
// TEST 02: pm-AMM Invariant Residual Bounds & Dynamic Swap Fee Ceiling
// ============================================================================

#[test]
fn test_02_pm_amm_invariant_residual_and_dynamic_fee() {
    let ls = [100_000_000u64, 10_000_000_000u64, 1_000_000_000_000u64];
    for &l in &ls {
        for p_pct in 1..=99 {
            let p_e9 = (p_pct as u64) * 10_000_000;
            let z = inv_cdf_e9(p_e9).unwrap();
            let (x, y) = reserves_from_z_l(z, l).unwrap();
            assert!(invariant_residual_e6(x, y, l).unwrap().abs() <= 2);
            let trade = l / 50;
            if let Ok(q) = quote_buy_yes(x, y, l, trade) {
                let r = invariant_residual_e6(q.x_new_e6, q.y_new_e6, l).unwrap();
                assert!(r <= 0 && r >= -3);
            }
            if let Ok(q) = quote_buy_no(x, y, l, trade) {
                let r = invariant_residual_e6(q.x_new_e6, q.y_new_e6, l).unwrap();
                assert!(r <= 0 && r >= -3);
            }
        }
    }

    // Dynamic fee helper properties
    let eq_fee = compute_dynamic_swap_fee_bps(20, 505_000_000, 500_000_000, 10_000, 10_000);
    assert_eq!(eq_fee, 20, "Inside 1% deadband pays exact base fee");

    let tox_fee = compute_dynamic_swap_fee_bps(20, 620_000_000, 500_000_000, 10_000, 10_000);
    assert!(tox_fee > 20 && tox_fee <= MAX_DYNAMIC_SWAP_FEE_BPS);

    let decayed_fee = compute_dynamic_swap_fee_bps(20, 500_000_000, 500_000_000, 1_000, 10_000);
    assert!(decayed_fee > 20 && decayed_fee <= 50);

    let extreme_fee = compute_dynamic_swap_fee_bps(30, 990_000_000, 100_000_000, 100, 10_000);
    assert_eq!(extreme_fee, MAX_DYNAMIC_SWAP_FEE_BPS);
}

// ============================================================================
// TEST 03: 2,000-Swap Randomized Fuzz w/ Dynamic L(t) Decay + MasterChef Harvest
// ============================================================================

#[test]
fn test_03_fuzz_2000_swaps_with_l_decay_and_masterchef_zero_drift() {
    let mut rng: u64 = 0xDEAD_BEEF_CAFE_BABE;
    let mut next_u64 = || -> u64 {
        rng ^= rng << 13;
        rng ^= rng >> 7;
        rng ^= rng << 17;
        rng
    };

    // Part A: 400 zero-fee round-trips NEVER profit by even 1 micro-USDC!
    let l0: u64 = 50_000_000_000;
    let (mut x, mut y) = reserves_from_z_l(0, l0).unwrap();
    let mut rt_checked = 0usize;
    for _ in 0..400 {
        let amt = 10_000 + (next_u64() % 2_000_000_000);
        if (next_u64() & 1) == 0 {
            if let Ok(qb) = quote_buy_yes(x, y, l0, amt) {
                if let Ok(qs) = quote_sell_yes(qb.x_new_e6, qb.y_new_e6, l0, qb.amount_out_e6) {
                    assert!(qs.amount_out_e6 <= amt, "YES round-trip exploit!");
                    rt_checked += 1;
                }
                if (next_u64() & 1) == 0 {
                    x = qb.x_new_e6;
                    y = qb.y_new_e6;
                }
            }
        } else if let Ok(qb) = quote_buy_no(x, y, l0, amt) {
            if let Ok(qs) = quote_sell_no(qb.x_new_e6, qb.y_new_e6, l0, qb.amount_out_e6) {
                assert!(qs.amount_out_e6 <= amt, "NO round-trip exploit!");
                rt_checked += 1;
            }
            if (next_u64() & 1) == 0 {
                x = qb.x_new_e6;
                y = qb.y_new_e6;
            }
        }
    }
    assert!(rt_checked >= 300);

    // Part B: 2,000 randomized swaps with L(t) decay + periodic MasterChef LP harvest (0 drift!)
    let open_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = open_ts + 7 * 86_400;
    let init_l0: u64 = 100_000_000_000;
    let z0 = inv_cdf_e9(600_000_000).unwrap();
    let (x0, y0) = reserves_from_z_l(z0, init_l0).unwrap();
    let deposit = x0.max(y0);

    let mut market = Market {
        tag: TAG_MARKET,
        market_id: 0,
        authority: [1u8; 32],
        symbol: pad_bytes("FUZZ-V2"),
        question: pad_bytes("2000-swap fuzz"),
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
        pyth_feed_id: SOL_FEED_ID,
        ewma_mark_prob_e9: 600_000_000,
        last_mark_ts: open_ts,
        ewma_half_life_secs: 60,
        max_mark_vel_e9_per_sec: 2_500_000,
        acc_sheltered_per_lp_q40: 0,
        total_swaps: 0,
        total_perp_trades: 0,
        last_trade_ts: open_ts,
        settled_pyth_conf_e6: 0,
        settled_pyth_slot: 0,
        unresolved_losing_oi_e6: 0,
        settlement_bounty_e6: 0,
        status: STATUS_ACTIVE,
        bump: 255,
    };
    let mut lp_spot = SpotPosition {
        tag: TAG_SPOT,
        market: [0x33; 32],
        owner: [1u8; 32],
        yes_shares_e6: 0,
        no_shares_e6: 0,
        lp_shares: deposit,
        sheltered_debt_e6: 0,
        bump: 254,
    };

    let mut user_yes: u64 = 0;
    let mut user_no: u64 = 0;
    let mut total_harvested: u64 = 0;
    let mut executed = 0usize;

    for step in 0..2000 {
        let now_ts = open_ts + ((step as i64) * 7 * 86_400) / 2100;
        sync_dynamic_liquidity(&mut market, now_ts).unwrap();

        if step % 100 == 50 {
            let pending = compute_pending_sheltered_e6(&market, &lp_spot).unwrap();
            if pending > 0 {
                market.sheltered_usdc_e6 -= pending;
                market.vault_usdc_e6 -= pending;
                lp_spot.sheltered_debt_e6 += pending;
                total_harvested += pending;
            }
        }

        let op = next_u64() % 4;
        let max_trade = (market.l_active_e6 / 15).max(100_000);
        let amt = 50_000 + (next_u64() % max_trade);

        match op {
            0 => {
                let fee = (amt as u128 * 20).div_ceil(10_000) as u64;
                let proto = (fee as u128 * 20 / 100) as u64;
                let lp_fee = fee - proto;
                let net_in = amt - fee;
                if let Ok(q) =
                    quote_buy_yes(market.x_yes_e6, market.y_no_e6, market.l_active_e6, net_in)
                {
                    market.x_yes_e6 = q.x_new_e6;
                    market.y_no_e6 = q.y_new_e6;
                    market.vault_usdc_e6 += net_in + lp_fee;
                    credit_sheltered_usdc(&mut market, lp_fee).unwrap();
                    user_yes += q.amount_out_e6;
                    executed += 1;
                }
            }
            1 => {
                let fee = (amt as u128 * 20).div_ceil(10_000) as u64;
                let proto = (fee as u128 * 20 / 100) as u64;
                let lp_fee = fee - proto;
                let net_in = amt - fee;
                if let Ok(q) =
                    quote_buy_no(market.x_yes_e6, market.y_no_e6, market.l_active_e6, net_in)
                {
                    market.x_yes_e6 = q.x_new_e6;
                    market.y_no_e6 = q.y_new_e6;
                    market.vault_usdc_e6 += net_in + lp_fee;
                    credit_sheltered_usdc(&mut market, lp_fee).unwrap();
                    user_no += q.amount_out_e6;
                    executed += 1;
                }
            }
            2 if user_yes > 10_000 => {
                let sell_amt = 10_000 + (next_u64() % (user_yes / 2 + 1));
                if let Ok(q) =
                    quote_sell_yes(market.x_yes_e6, market.y_no_e6, market.l_active_e6, sell_amt)
                {
                    let gross = q.amount_out_e6;
                    let fee = (gross as u128 * 20).div_ceil(10_000) as u64;
                    let proto = (fee as u128 * 20 / 100) as u64;
                    let lp_fee = fee - proto;
                    let net_usdc = gross - fee;
                    market.x_yes_e6 = q.x_new_e6;
                    market.y_no_e6 = q.y_new_e6;
                    market.vault_usdc_e6 -= net_usdc + proto;
                    credit_sheltered_usdc(&mut market, lp_fee).unwrap();
                    user_yes -= sell_amt;
                    executed += 1;
                }
            }
            3 if user_no > 10_000 => {
                let sell_amt = 10_000 + (next_u64() % (user_no / 2 + 1));
                if let Ok(q) =
                    quote_sell_no(market.x_yes_e6, market.y_no_e6, market.l_active_e6, sell_amt)
                {
                    let gross = q.amount_out_e6;
                    let fee = (gross as u128 * 20).div_ceil(10_000) as u64;
                    let proto = (fee as u128 * 20 / 100) as u64;
                    let lp_fee = fee - proto;
                    let net_usdc = gross - fee;
                    market.x_yes_e6 = q.x_new_e6;
                    market.y_no_e6 = q.y_new_e6;
                    market.vault_usdc_e6 -= net_usdc + proto;
                    credit_sheltered_usdc(&mut market, lp_fee).unwrap();
                    user_no -= sell_amt;
                    executed += 1;
                }
            }
            _ => {}
        }

        let total_yes = market.x_yes_e6 + market.sheltered_yes_e6 + user_yes;
        let total_no = market.y_no_e6 + market.sheltered_no_e6 + user_no;
        assert_eq!(market.vault_usdc_e6, market.sheltered_usdc_e6 + total_yes);
        assert_eq!(market.vault_usdc_e6, market.sheltered_usdc_e6 + total_no);
        let z_now = z_from_reserves(market.x_yes_e6, market.y_no_e6, market.l_active_e6).unwrap();
        assert!(z_now.abs() <= Z_MAX_E9 + 2);
    }

    assert!(executed >= 1500);
    assert!(total_harvested > 0);
    println!(
        "[TEST 03] {} roundtrips (0 exploits), {} swaps w/ L(t) decay & ${:.2} MasterChef harvested (0 drift!)",
        rt_checked,
        executed,
        total_harvested as f64 / 1e6
    );
}

// ============================================================================
// TEST 04: LVR Benchmark — Dynamic pm-AMM vs Static pm-AMM vs CPMM (~48% cut)
// ============================================================================

#[test]
fn test_04_lvr_benchmark_dynamic_vs_static_vs_cpmm() {
    let l0: f64 = 100_000.0;
    let v0: f64 = l0 * ref_phi_f64(0.0);
    let k_cpmm: f64 = v0 * v0;

    let n_paths: usize = 200;
    let steps: usize = 168;
    let t_years: f64 = 7.0 / 365.0;
    let dt: f64 = t_years / (steps as f64);
    let sigma: f64 = 0.80;
    let sqrt_dt = dt.sqrt();

    let mut rng: u64 = 0x1337_501A_4A00_2026;
    let mut next_uniform = || -> f64 {
        rng = rng
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (((rng >> 11) as f64) / ((1u64 << 53) as f64)).clamp(1e-12, 1.0 - 1e-12)
    };
    let mut next_normal = || -> f64 {
        let u1 = next_uniform();
        let u2 = next_uniform();
        (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()
    };

    let mut sum_lvr_dyn = 0.0;
    let mut sum_lvr_stat = 0.0;
    let mut sum_lvr_cpmm = 0.0;

    for _ in 0..n_paths {
        let mut s: f64 = 100.0;
        let mut d_l = l0;
        let (mut d_x, mut d_y) = (v0, v0);
        let (mut s_x, mut s_y) = (v0, v0);
        let (mut c_x, mut c_y) = (v0, v0);

        for step in 1..=steps {
            s *= (-0.5 * sigma * sigma * dt + sigma * sqrt_dt * next_normal()).exp();
            let tau_years = ((steps - step) as f64) * dt;
            let p_true = if step == steps {
                if s >= 100.0 { 0.999 } else { 0.001 }
            } else {
                let d2 = ((s / 100.0).ln() - 0.5 * sigma * sigma * tau_years)
                    / (sigma * tau_years.sqrt());
                ref_cdf_f64(d2).clamp(0.001, 0.999)
            };
            let z_true = (inv_cdf_e9((p_true * 1e9) as u64).unwrap() as f64) / 1e9;
            let phi_z = ref_phi_f64(z_true);

            let l_target = compute_dynamic_l_target(
                (l0 * 1e6) as u64,
                0,
                (steps as i64) * 3600,
                3600,
                (step as i64) * 3600,
            )
            .unwrap() as f64
                / 1e6;
            if l_target < d_l {
                let alpha = l_target / d_l;
                d_x *= alpha;
                d_y *= alpha;
                d_l = l_target;
            }

            let d_x_new = d_l * (phi_z - z_true * (1.0 - p_true));
            let d_y_new = d_l * (phi_z + z_true * p_true);
            sum_lvr_dyn += (p_true * (d_x - d_x_new) + (1.0 - p_true) * (d_y - d_y_new)).max(0.0);
            d_x = d_x_new;
            d_y = d_y_new;

            let s_x_new = l0 * (phi_z - z_true * (1.0 - p_true));
            let s_y_new = l0 * (phi_z + z_true * p_true);
            sum_lvr_stat += (p_true * (s_x - s_x_new) + (1.0 - p_true) * (s_y - s_y_new)).max(0.0);
            s_x = s_x_new;
            s_y = s_y_new;

            let c_x_new = (k_cpmm * (1.0 - p_true) / p_true).sqrt();
            let c_y_new = (k_cpmm * p_true / (1.0 - p_true)).sqrt();
            sum_lvr_cpmm += (p_true * (c_x - c_x_new) + (1.0 - p_true) * (c_y - c_y_new)).max(0.0);
            c_x = c_x_new;
            c_y = c_y_new;
        }
    }

    let red_vs_static = (1.0 - sum_lvr_dyn / sum_lvr_stat) * 100.0;
    let red_vs_cpmm = (1.0 - sum_lvr_dyn / sum_lvr_cpmm) * 100.0;
    println!(
        "[TEST 04] LVR reduction: {:.2}% vs static pm-AMM, {:.2}% vs CPMM",
        red_vs_static, red_vs_cpmm
    );
    assert!(red_vs_static > 35.0);
    assert!(red_vs_cpmm > 45.0);
}

// ============================================================================
// TEST 05: Full End-to-End Lifecycle Across ALL 17 Instructions & PPMEVT02 Logs
// ============================================================================

#[test]
fn test_05_e2e_all_17_instructions_and_events() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 10 * 86_400;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(1);
    let trader_a = bank.create_funded_wallet(2);
    let trader_b = bank.create_funded_wallet(3);
    let lp_c = bank.create_funded_wallet(4);
    let whale = bank.create_funded_wallet(5);
    let keeper = bank.create_funded_wallet(6);

    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (admin_u, _) = UserAccount::pda(&pid, &admin);
    let (a_u, _) = UserAccount::pda(&pid, &trader_a);
    let (b_u, _) = UserAccount::pda(&pid, &trader_b);
    let (c_u, _) = UserAccount::pda(&pid, &lp_c);
    let (w_u, _) = UserAccount::pda(&pid, &whale);
    let (k_u, _) = UserAccount::pda(&pid, &keeper);

    // [Tag 0] InitConfig & [Tag 1] InitAndFaucet
    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(trader_a, 1);
    bank.faucet(trader_b, 1);
    bank.faucet(lp_c, 1);
    bank.faucet(whale, 3);

    // [Tag 16] SetProtocolPaused toggle on/off
    bank.execute(
        &[(admin, true, true), (config_pda, false, true)],
        &PulseInstruction::SetProtocolPaused { paused: 1 },
    )
    .unwrap();
    assert_eq!(bank.get_config().paused, 1);
    bank.execute(
        &[(admin, true, true), (config_pda, false, true)],
        &PulseInstruction::SetProtocolPaused { paused: 0 },
    )
    .unwrap();
    assert_eq!(bank.get_config().paused, 0);

    // [Tag 2] CreateMarket (with Pyth SOL feed + $5 settlement bounty escrowed)
    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        expiry_ts,
        10_000_000_000,
        550_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        5_000_000,
    );
    let (admin_spot, _) = SpotPosition::pda(&pid, &mkt, &admin);
    let (a_spot, _) = SpotPosition::pda(&pid, &mkt, &trader_a);
    let (c_spot, _) = SpotPosition::pda(&pid, &mkt, &lp_c);
    let (w_spot, _) = SpotPosition::pda(&pid, &mkt, &whale);
    let (a_perp, _) = PerpPosition::pda(&pid, &mkt, &trader_a);
    let (b_perp, _) = PerpPosition::pda(&pid, &mkt, &trader_b);
    let (w_perp, _) = PerpPosition::pda(&pid, &mkt, &whale);

    // [Tag 12] MintMergeCompleteSet: Mint 200 USDC -> 200 YES + 200 NO, then Merge 50 back
    bank.execute(
        &[
            (trader_a, true, true),
            (config_pda, false, false),
            (a_u, false, true),
            (mkt, false, true),
            (a_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::MintMergeCompleteSet {
            is_mint: 1,
            amount_e6: 200_000_000,
        },
    )
    .unwrap();
    assert_eq!(bank.get_spot(0, &trader_a).yes_shares_e6, 200_000_000);
    assert_eq!(bank.get_spot(0, &trader_a).no_shares_e6, 200_000_000);
    bank.execute(
        &[
            (trader_a, true, true),
            (config_pda, false, false),
            (a_u, false, true),
            (mkt, false, true),
            (a_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::MintMergeCompleteSet {
            is_mint: 0,
            amount_e6: 50_000_000,
        },
    )
    .unwrap();
    assert_eq!(bank.get_spot(0, &trader_a).yes_shares_e6, 150_000_000);

    // [Tag 4] AddLiquidity
    bank.execute(
        &[
            (lp_c, true, true),
            (config_pda, false, false),
            (c_u, false, true),
            (mkt, false, true),
            (c_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::AddLiquidity {
            usdc_amount_e6: 2_000_000_000,
            min_lp_shares: 1,
        },
    )
    .unwrap();

    // [Tag 3] SwapSpot (Buy YES then Sell YES)
    bank.execute(
        &[
            (trader_a, true, true),
            (config_pda, false, true),
            (a_u, false, true),
            (mkt, false, true),
            (a_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 500_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    bank.execute(
        &[
            (trader_a, true, true),
            (config_pda, false, true),
            (a_u, false, true),
            (mkt, false, true),
            (a_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 0,
            outcome: OUTCOME_YES,
            amount_in_e6: 100_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();

    // [Tag 13] HarvestShelteredUsdc (admin harvests LP swap fees with 0 curve impact!)
    let p_before_harvest = bank.get_market(0).last_prob_e9;
    bank.execute(
        &[
            (admin, true, true),
            (admin_u, false, true),
            (mkt, false, true),
            (admin_spot, false, true),
        ],
        &PulseInstruction::HarvestShelteredUsdc,
    )
    .unwrap();
    assert_eq!(bank.get_market(0).last_prob_e9, p_before_harvest);

    // [Tag 6] OpenOrModifyPerp: Trader A 5x Long, Trader B 3x Short
    bank.execute(
        &[
            (trader_a, true, true),
            (config_pda, false, true),
            (a_u, false, true),
            (mkt, false, true),
            (a_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    bank.execute(
        &[
            (trader_b, true, true),
            (config_pda, false, true),
            (b_u, false, true),
            (mkt, false, true),
            (b_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 30_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // [Tag 8] CrankFundingAndOracle after warping 24h
    bank.warp(86_400);
    bank.execute(
        &[(keeper, true, true), (mkt, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 162_500_000,
            oracle_fair_prob_e9: 540_000_000,
        },
    )
    .unwrap();

    // Whale swaps NO, then warp 600s so EWMA catches up -> triggers partial liquidation of Trader A!
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_NO,
            amount_in_e6: 3_500_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    bank.warp(600);
    bank.execute(
        &[(keeper, true, true), (mkt, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 155_000_000,
            oracle_fair_prob_e9: 420_000_000,
        },
    )
    .unwrap();

    // [Tag 9] LiquidatePerp (active partial/full liquidation)
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (a_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::LiquidatePerp,
    )
    .unwrap();
    assert_eq!(bank.get_user(&keeper).total_liquidations, 1);

    // [Tag 7] ClosePerp (Trader B closes profitable short)
    bank.execute(
        &[
            (trader_b, true, true),
            (config_pda, false, true),
            (b_u, false, true),
            (mkt, false, true),
            (b_perp, false, true),
        ],
        &PulseInstruction::ClosePerp { min_payout_e6: 1 },
    )
    .unwrap();

    // Whale opens 2x Long so post-resolution winner perp claim is exercised
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 500_000_000,
            leverage_bps: 20_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // [Tag 5] RemoveLiquidity
    let c_half = bank.get_spot(0, &lp_c).lp_shares / 2;
    bank.execute(
        &[
            (lp_c, true, true),
            (config_pda, false, false),
            (c_u, false, true),
            (mkt, false, true),
            (c_spot, false, true),
        ],
        &PulseInstruction::RemoveLiquidity {
            lp_shares_burn: c_half,
            min_usdc_out_e6: 1,
        },
    )
    .unwrap();

    // Warp past expiry and settle permissionlessly via [Tag 14] ResolveMarketPyth!
    bank.now_ts = expiry_ts + 15;
    let pyth_acc = Pubkey::new_from_array([0x99; 32]);
    let pyth_bytes = build_pyth_price_update_v2(
        SOL_FEED_ID,
        VERIFICATION_LEVEL_FULL,
        172_50000000, // $172.50 >= $165.00 -> YES
        50_000000,    // $0.50 conf (< 0.3%)
        -8,
        expiry_ts + 10,
        expiry_ts - 5,
        300_000_123,
    );
    bank.put_account(pyth_acc, PYTH_RECEIVER_PROGRAM_ID, pyth_bytes);
    let keeper_bal_before_pyth = bank.get_user(&keeper).usdc_balance;
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (pyth_acc, false, false),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::ResolveMarketPyth,
    )
    .unwrap();
    assert_eq!(bank.get_market(0).status, STATUS_RESOLVED_YES);
    assert_eq!(
        bank.get_user(&keeper).usdc_balance,
        keeper_bal_before_pyth + 5_000_000
    );

    // [Tag 11] ClaimSettled for all participants
    for &(wallet, upda, spda, ppda_opt) in &[
        (admin, admin_u, admin_spot, None),
        (lp_c, c_u, c_spot, None),
        (trader_a, a_u, a_spot, Some(a_perp)),
        (whale, w_u, w_spot, Some(w_perp)),
    ] {
        let mut metas = vec![
            (wallet, true, true),
            (config_pda, false, true),
            (upda, false, true),
            (mkt, false, true),
            (spda, false, true),
        ];
        if let Some(pp) = ppda_opt {
            metas.push((pp, false, true));
        }
        bank.execute(&metas, &PulseInstruction::ClaimSettled).unwrap();
    }

    let m_final = bank.get_market(0);
    let cfg_final = bank.get_config();
    assert_eq!(m_final.vault_usdc_e6, 0, "Exact 0-drift vault solvency!");
    assert_eq!(m_final.total_lp_shares, 0);
    assert_eq!(m_final.sheltered_usdc_e6, 0);
    assert_eq!(cfg_final.total_locked_perp_collateral_e6, 0);
    assert_eq!(cfg_final.global_net_perp_oi_e6, 0);

    // Verify captured PPMEVT02 events decode cleanly to exact fixed lengths!
    let mut swap_ev_count = 0;
    let mut perp_ev_count = 0;
    let mut resolve_ev_count = 0;
    for raw in &bank.events {
        assert_eq!(&raw[0..8], &EVENT_MAGIC);
        match raw[8] {
            EVENT_KIND_SWAP => {
                assert_eq!(raw.len(), SwapEvent::LEN);
                let _ = SwapEvent::try_from_slice(raw).unwrap();
                swap_ev_count += 1;
            }
            EVENT_KIND_PERP => {
                assert_eq!(raw.len(), PerpEvent::LEN);
                let _ = PerpEvent::try_from_slice(raw).unwrap();
                perp_ev_count += 1;
            }
            EVENT_KIND_RESOLVE => {
                assert_eq!(raw.len(), ResolveEvent::LEN);
                let ev = ResolveEvent::try_from_slice(raw).unwrap();
                assert_eq!(ev.is_pyth, 1);
                assert_eq!(ev.bounty_e6, 5_000_000);
                resolve_ev_count += 1;
            }
            other => panic!("unexpected event kind {}", other),
        }
    }
    assert!(swap_ev_count >= 3);
    assert!(perp_ev_count >= 5);
    assert_eq!(resolve_ev_count, 1);
    println!(
        "[TEST 05] E2E passed! Events captured: {} swaps, {} perps, {} resolve; final vault=0",
        swap_ev_count, perp_ev_count, resolve_ev_count
    );
}

// ============================================================================
// TEST 06: RT-A Post-Expiry Hard Freeze & Merge Escape Hatch
// ============================================================================

#[test]
fn test_06_rt_a_post_expiry_hard_freeze_and_merge_escape() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 7200;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(10);
    let trader = bank.create_funded_wallet(11);
    let keeper = bank.create_funded_wallet(12);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (t_u, _) = UserAccount::pda(&pid, &trader);
    let (k_u, _) = UserAccount::pda(&pid, &keeper);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(trader, 1);
    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        expiry_ts,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (admin_spot, _) = SpotPosition::pda(&pid, &mkt, &admin);
    let (admin_u, _) = UserAccount::pda(&pid, &admin);
    let (t_spot, _) = SpotPosition::pda(&pid, &mkt, &trader);
    let (t_perp, _) = PerpPosition::pda(&pid, &mkt, &trader);

    // Pre-expiry: Mint complete set & open perp
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, false),
            (t_u, false, true),
            (mkt, false, true),
            (t_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::MintMergeCompleteSet {
            is_mint: 1,
            amount_e6: 500_000_000,
        },
    )
    .unwrap();
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 100_000_000,
            leverage_bps: 30_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // Warp strictly to expiry_ts
    bank.now_ts = expiry_ts;

    // 1. SwapSpot blocked
    assert_eq!(
        bank.execute(
            &[
                (trader, true, true),
                (config_pda, false, true),
                (t_u, false, true),
                (mkt, false, true),
                (t_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::SwapSpot {
                is_buy: 1,
                outcome: OUTCOME_YES,
                amount_in_e6: 100_000_000,
                min_amount_out_e6: 1,
            },
        )
        .unwrap_err(),
        PulseError::MarketExpired.into()
    );

    // 2. AddLiquidity blocked
    assert_eq!(
        bank.execute(
            &[
                (trader, true, true),
                (config_pda, false, false),
                (t_u, false, true),
                (mkt, false, true),
                (t_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::AddLiquidity {
                usdc_amount_e6: 100_000_000,
                min_lp_shares: 1,
            },
        )
        .unwrap_err(),
        PulseError::MarketExpired.into()
    );

    // 3. RemoveLiquidity blocked
    assert_eq!(
        bank.execute(
            &[
                (admin, true, true),
                (config_pda, false, false),
                (admin_u, false, true),
                (mkt, false, true),
                (admin_spot, false, true),
            ],
            &PulseInstruction::RemoveLiquidity {
                lp_shares_burn: 1_000_000,
                min_usdc_out_e6: 1,
            },
        )
        .unwrap_err(),
        PulseError::MarketExpired.into()
    );

    // 4. OpenOrModifyPerp blocked
    assert_eq!(
        bank.execute(
            &[
                (trader, true, true),
                (config_pda, false, true),
                (t_u, false, true),
                (mkt, false, true),
                (t_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_LONG_YES,
                collateral_e6: 50_000_000,
                leverage_bps: 20_000,
                limit_prob_e9: 0,
            },
        )
        .unwrap_err(),
        PulseError::MarketExpired.into()
    );

    // 5. ClosePerp blocked
    assert_eq!(
        bank.execute(
            &[
                (trader, true, true),
                (config_pda, false, true),
                (t_u, false, true),
                (mkt, false, true),
                (t_perp, false, true),
            ],
            &PulseInstruction::ClosePerp { min_payout_e6: 0 },
        )
        .unwrap_err(),
        PulseError::MarketExpired.into()
    );

    // 6. Active LiquidatePerp blocked
    assert_eq!(
        bank.execute(
            &[
                (keeper, true, true),
                (config_pda, false, true),
                (k_u, false, true),
                (mkt, false, true),
                (t_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::LiquidatePerp,
        )
        .unwrap_err(),
        PulseError::MarketExpired.into()
    );

    // 7. Mint blocked post-expiry
    assert_eq!(
        bank.execute(
            &[
                (trader, true, true),
                (config_pda, false, false),
                (t_u, false, true),
                (mkt, false, true),
                (t_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::MintMergeCompleteSet {
                is_mint: 1,
                amount_e6: 100_000_000,
            },
        )
        .unwrap_err(),
        PulseError::MarketExpired.into()
    );

    // 8. Merge STILL SUCCEEDS post-expiry pre-resolution!
    let bal_before = bank.get_user(&trader).usdc_balance;
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, false),
            (t_u, false, true),
            (mkt, false, true),
            (t_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::MintMergeCompleteSet {
            is_mint: 0,
            amount_e6: 500_000_000,
        },
    )
    .unwrap();
    assert_eq!(bank.get_user(&trader).usdc_balance, bal_before + 500_000_000);

    // 9. Funding & EWMA clamped strictly to expiry_ts even 10 hours past expiry!
    bank.now_ts = expiry_ts + 36_000;
    bank.execute(
        &[(keeper, true, true), (mkt, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 165_000_000,
            oracle_fair_prob_e9: 500_000_000,
        },
    )
    .unwrap();
    let f1 = bank.get_market(0).cum_funding_e9;
    assert_eq!(bank.get_market(0).last_funding_ts, expiry_ts);
    assert_eq!(bank.get_market(0).last_mark_ts, expiry_ts);
    bank.warp(86_400);
    bank.execute(
        &[(keeper, true, true), (mkt, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 165_000_000,
            oracle_fair_prob_e9: 500_000_000,
        },
    )
    .unwrap();
    assert_eq!(bank.get_market(0).cum_funding_e9, f1, "Zero post-expiry funding!");
}

// ============================================================================
// TEST 07: RT-B Same-Slot Flash-Swap Perp Attack — Guaranteed Negative EV
// ============================================================================

#[test]
fn test_07_rt_b_same_slot_flash_swap_perp_attack_negative_ev() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(20);
    let attacker = bank.create_funded_wallet(21);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (att_u, _) = UserAccount::pda(&pid, &attacker);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(attacker, 2);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 86_400 * 7,
        10_000_000_000, // $10k L0
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (att_spot, _) = SpotPosition::pda(&pid, &mkt, &attacker);
    let (att_perp, _) = PerpPosition::pda(&pid, &mkt, &attacker);

    let att_start_bal = bank.get_user(&attacker).usdc_balance;
    let ins_start = bank.get_config().insurance_vault_usdc;

    // Step 1 (Slot T): Attacker opens 5x Long ($2,000 collateral -> $10,000 size)
    bank.execute(
        &[
            (attacker, true, true),
            (config_pda, false, true),
            (att_u, false, true),
            (mkt, false, true),
            (att_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 2_000_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let ewma_before = bank.get_market(0).ewma_mark_prob_e9;

    // Step 2 (SAME SLOT, dt == 0): Attacker flash-swaps $5,000 Buy YES driving spot P 0.50 -> ~0.68+!
    bank.execute(
        &[
            (attacker, true, true),
            (config_pda, false, true),
            (att_u, false, true),
            (mkt, false, true),
            (att_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 5_000_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    let m_flash = bank.get_market(0);
    assert!(m_flash.last_prob_e9 > 650_000_000, "Spot jumped sharply!");
    assert_eq!(
        m_flash.ewma_mark_prob_e9, ewma_before,
        "dt == 0 => delta_ewma == 0 STRICTLY!"
    );

    // Step 3 (SAME SLOT): Attacker tries to harvest profit via ClosePerp
    bank.execute(
        &[
            (attacker, true, true),
            (config_pda, false, true),
            (att_u, false, true),
            (mkt, false, true),
            (att_perp, false, true),
        ],
        &PulseInstruction::ClosePerp { min_payout_e6: 0 },
    )
    .unwrap();

    // Step 4 (SAME SLOT): Attacker dumps YES shares back to unwind flash-swap
    let yes_held = bank.get_spot(0, &attacker).yes_shares_e6;
    bank.execute(
        &[
            (attacker, true, true),
            (config_pda, false, true),
            (att_u, false, true),
            (mkt, false, true),
            (att_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 0,
            outcome: OUTCOME_YES,
            amount_in_e6: yes_held,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();

    let att_end_bal = bank.get_user(&attacker).usdc_balance;
    let ins_end = bank.get_config().insurance_vault_usdc;
    let attack_pnl = (att_end_bal as i128) - (att_start_bal as i128);
    println!(
        "[TEST 07] RT-B Same-slot flash-swap attack PnL = ${:.2}, insurance delta = +${:.2}",
        attack_pnl as f64 / 1e6,
        (ins_end - ins_start) as f64 / 1e6
    );
    assert!(attack_pnl < -50_000_000, "Attacker must suffer steep loss!");
    assert!(ins_end > ins_start, "Insurance vault must strictly grow!");
}

// ============================================================================
// TEST 08: RT-B Cross-Slot EWMA-Lag Arbitrage — Defeated by Dual-Price Fill
// ============================================================================

#[test]
fn test_08_rt_b_cross_slot_ewma_lag_arb_negative_ev() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(22);
    let whale = bank.create_funded_wallet(23);
    let arb_long = bank.create_funded_wallet(24);
    let arb_short = bank.create_funded_wallet(25);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (w_u, _) = UserAccount::pda(&pid, &whale);
    let (al_u, _) = UserAccount::pda(&pid, &arb_long);
    let (as_u, _) = UserAccount::pda(&pid, &arb_short);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(whale, 2);
    bank.faucet(arb_long, 1);
    bank.faucet(arb_short, 1);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 86_400 * 7,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (w_spot, _) = SpotPosition::pda(&pid, &mkt, &whale);
    let (al_perp, _) = PerpPosition::pda(&pid, &mkt, &arb_long);
    let (as_perp, _) = PerpPosition::pda(&pid, &mkt, &arb_short);

    // Whale pushes spot from 0.50 -> ~0.60
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 2_500_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();

    // Advance 2 seconds: velocity clamp caps EWMA move to <= 0.25%/s * 2s = 0.005 (ewma <= 0.505)
    bank.warp(2);

    // Arb Long tries to buy at lagging EWMA (~0.501): Dual-Price fills at max(spot, ewma) + skew >= spot!
    let spot_now = bank.get_market(0).last_prob_e9;
    bank.execute(
        &[
            (arb_long, true, true),
            (config_pda, false, true),
            (al_u, false, true),
            (mkt, false, true),
            (al_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 500_000_000,
            leverage_bps: 20_000, // 2x
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let long_pos = bank.get_perp(0, &arb_long);
    let ewma_after_2s = bank.get_market(0).ewma_mark_prob_e9;
    assert!(ewma_after_2s <= 505_000_000, "Velocity clamp enforced!");
    assert!(
        long_pos.entry_prob_e9 >= spot_now,
        "Cannot buy at lagging EWMA! entry={} >= spot={}",
        long_pos.entry_prob_e9,
        spot_now
    );

    // Arb Short tries to short at spot (~0.60): Dual-Price fills at min(spot, ewma) <= ewma!
    bank.execute(
        &[
            (arb_short, true, true),
            (config_pda, false, true),
            (as_u, false, true),
            (mkt, false, true),
            (as_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 500_000_000,
            leverage_bps: 20_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let short_pos = bank.get_perp(0, &arb_short);
    assert!(
        short_pos.entry_prob_e9 <= ewma_after_2s,
        "Cannot short above lagging EWMA! entry={} <= ewma={}",
        short_pos.entry_prob_e9,
        ewma_after_2s
    );
}

// ============================================================================
// TEST 09: RT-B Post-Open Adverse-Fill EWMA Health Guard
// ============================================================================

#[test]
fn test_09_rt_b_post_open_adverse_fill_ewma_health_guard() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(26);
    let whale = bank.create_funded_wallet(27);
    let trader = bank.create_funded_wallet(28);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (w_u, _) = UserAccount::pda(&pid, &whale);
    let (t_u, _) = UserAccount::pda(&pid, &trader);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(whale, 2);
    bank.faucet(trader, 1);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 86_400 * 7,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (w_spot, _) = SpotPosition::pda(&pid, &mkt, &whale);
    let (t_perp, _) = PerpPosition::pda(&pid, &mkt, &trader);

    // Whale moves spot from 0.50 -> ~0.68 in same slot while EWMA stays at 0.50!
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 5_000_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();

    // Opening 5x Long at fill=0.68 while EWMA=0.50 yields immediate 2% margin < 8% maint -> REJECTED!
    let err = bank
        .execute(
            &[
                (trader, true, true),
                (config_pda, false, true),
                (t_u, false, true),
                (mkt, false, true),
                (t_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_LONG_YES,
                collateral_e6: 200_000_000,
                leverage_bps: 50_000,
                limit_prob_e9: 0,
            },
        )
        .unwrap_err();
    assert_eq!(err, PulseError::InsufficientBalance.into());

    // Lower leverage (2x -> 50% margin - 18% spread = 32% > 8% maint) SUCCEEDS cleanly!
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 20_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
}

// ============================================================================
// TEST 10: RT-B Post-Trade Toxicity Swap Fee (First-Strike Sweep Cannot Evade)
// ============================================================================

#[test]
fn test_10_rt_b_post_trade_toxicity_swap_fee() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(29);
    let small = bank.create_funded_wallet(30);
    let whale = bank.create_funded_wallet(31);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (s_u, _) = UserAccount::pda(&pid, &small);
    let (w_u, _) = UserAccount::pda(&pid, &whale);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(small, 1);
    bank.faucet(whale, 2);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 86_400 * 7,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (s_spot, _) = SpotPosition::pda(&pid, &mkt, &small);
    let (w_spot, _) = SpotPosition::pda(&pid, &mkt, &whale);

    // Small equilibrium swap ($100) pays exact 20 bps ($0.20)
    bank.execute(
        &[
            (small, true, true),
            (config_pda, false, true),
            (s_u, false, true),
            (mkt, false, true),
            (s_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 100_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    let fee_small = bank.get_market(0).cumulative_fees_e6;
    assert_eq!(fee_small, 200_000, "Small swap pays exact 20 bps base fee");

    // Large first-strike toxic sweep ($4,000) from near-equilibrium pays > 20 bps surcharge!
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 4_000_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    let fee_whale = bank.get_market(0).cumulative_fees_e6 - fee_small;
    let base_fee_whale = 4_000_000_000u64 * 20 / 10_000;
    let max_fee_whale = 4_000_000_000u64 * (MAX_DYNAMIC_SWAP_FEE_BPS as u64) / 10_000;
    assert!(
        fee_whale > base_fee_whale && fee_whale <= max_fee_whale,
        "Toxic sweep fee {} must exceed base {} and stay <= cap {}",
        fee_whale,
        base_fee_whale,
        max_fee_whale
    );
}

// ============================================================================
// TEST 11: RT-C Closed-Form Scale-Invariant Partial Liquidation (0-Drift)
// ============================================================================

#[test]
fn test_11_rt_c_closed_form_partial_liquidation_health_and_conservation() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(32);
    let trader = bank.create_funded_wallet(33);
    let whale = bank.create_funded_wallet(34);
    let keeper = bank.create_funded_wallet(35);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (t_u, _) = UserAccount::pda(&pid, &trader);
    let (w_u, _) = UserAccount::pda(&pid, &whale);
    let (k_u, _) = UserAccount::pda(&pid, &keeper);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(trader, 1);
    bank.faucet(whale, 2);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 86_400 * 7,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (w_spot, _) = SpotPosition::pda(&pid, &mkt, &whale);
    let (t_perp, _) = PerpPosition::pda(&pid, &mkt, &trader);

    // Trader opens 5x Long ($200 collateral -> $1,000 size)
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // Whale moves spot down ~13% (so Trader margin drops to ~6.5% < 8%, > 3% critical floor!)
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_NO,
            amount_in_e6: 2_200_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();

    // Advance 600s so EWMA fully converges to spot (~0.37)
    bank.warp(600);
    bank.execute(
        &[(keeper, true, true), (mkt, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 158_000_000,
            oracle_fair_prob_e9: 370_000_000,
        },
    )
    .unwrap();

    let pos_before = bank.get_perp(0, &trader);
    let cfg_before = bank.get_config();
    let mkt_before = bank.get_market(0);
    let (eq_before, _, _) =
        compute_perp_equity(&pos_before, mkt_before.ewma_mark_prob_e9, mkt_before.cum_funding_e9)
            .unwrap();
    let margin_before_bps = (eq_before * 10_000) / (pos_before.size_e6 as i128);
    assert!(
        margin_before_bps > 350 && margin_before_bps < 800,
        "Pre-liq margin must be in partial-liq band (350..800 bps), got {} bps",
        margin_before_bps
    );

    // Execute permissionless LiquidatePerp -> MUST take closed-form Partial branch!
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::LiquidatePerp,
    )
    .unwrap();

    let pos_after = bank.get_perp(0, &trader);
    let cfg_after = bank.get_config();
    let mkt_after = bank.get_market(0);
    let keeper_after = bank.get_user(&keeper);

    assert_eq!(pos_after.is_open, 1, "Position survives via partial liquidation!");
    assert_eq!(pos_after.partial_liq_count, 1);
    assert!(pos_after.size_e6 < pos_before.size_e6 && pos_after.size_e6 >= 1_000_000);

    // Verify exact OI & global net skew decrement
    let closed_ds = pos_before.size_e6 - pos_after.size_e6;
    assert_eq!(mkt_after.long_oi_e6, mkt_before.long_oi_e6 - closed_ds);
    assert_eq!(
        cfg_after.global_net_perp_oi_e6,
        cfg_before.global_net_perp_oi_e6 - closed_ds
    );

    // Verify exact 0-drift micro-USDC conservation:
    // C_rem + (ins_after - ins_before) + keeper_bounty == C_before!
    let ins_delta = cfg_after.insurance_vault_usdc - cfg_before.insurance_vault_usdc;
    let bounty = keeper_after.usdc_balance;
    assert_eq!(
        pos_after.collateral_e6 + ins_delta + bounty,
        pos_before.collateral_e6,
        "EXACT 0-drift micro-USDC conservation failed!"
    );
    assert_eq!(
        cfg_after.total_locked_perp_collateral_e6,
        pos_after.collateral_e6
    );

    // Verify post-partial health restored strictly >= target_partial_margin_bps (1200 bps = 12%)!
    let (eq_after, _, _) =
        compute_perp_equity(&pos_after, mkt_after.ewma_mark_prob_e9, mkt_after.cum_funding_e9)
            .unwrap();
    let margin_after_bps = (eq_after * 10_000) / (pos_after.size_e6 as i128);
    assert!(
        margin_after_bps >= DEFAULT_TARGET_PARTIAL_MARGIN_BPS as i128,
        "Post-partial margin {} bps < 1200 bps target!",
        margin_after_bps
    );

    // Immediate second liquidation MUST be rejected with PositionHealthy!
    assert_eq!(
        bank.execute(
            &[
                (keeper, true, true),
                (config_pda, false, true),
                (k_u, false, true),
                (mkt, false, true),
                (t_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::LiquidatePerp,
        )
        .unwrap_err(),
        PulseError::PositionHealthy.into()
    );
    println!(
        "[TEST 11] Partial Liq: {}bps -> {}bps (closed ${:.2}, kept ${:.2}, bounty ${:.2}, 0 drift!)",
        margin_before_bps,
        margin_after_bps,
        closed_ds as f64 / 1e6,
        pos_after.size_e6 as f64 / 1e6,
        bounty as f64 / 1e6
    );
}

// ============================================================================
// TEST 12: RT-C Critical Equity -> 100% Full Liq Fallback & Explicit Bad Debt
// ============================================================================

#[test]
fn test_12_rt_c_critical_equity_full_liquidation_and_bad_debt() {
    let cfg = ProtocolConfig {
        tag: TAG_CONFIG,
        admin: [1; 32],
        market_count: 1,
        insurance_vault_usdc: INITIAL_INSURANCE_RESERVE_E6,
        total_locked_perp_collateral_e6: 200_000_000,
        bad_debt_e6: 0,
        adl_threshold_usdc: DEFAULT_ADL_THRESHOLD_USDC,
        global_net_perp_oi_e6: 1_000_000_000,
        swap_fee_bps: 20,
        perp_fee_bps: 10,
        max_leverage_x: 5,
        maintenance_margin_bps: 800,
        liquidation_bounty_bps: 200,
        liq_ins_penalty_bps: DEFAULT_LIQ_INS_PENALTY_BPS,
        target_partial_margin_bps: DEFAULT_TARGET_PARTIAL_MARGIN_BPS,
        max_skew_ins_bps: DEFAULT_MAX_SKEW_INS_BPS,
        paused: 0,
        bump: 254,
    };
    let pos = PerpPosition {
        tag: TAG_PERP,
        market: [2; 32],
        owner: [3; 32],
        is_open: 1,
        direction: DIR_LONG_YES,
        size_e6: 1_000_000_000,
        entry_prob_e9: 500_000_000,
        collateral_e6: 200_000_000,
        entry_cum_funding_e9: 0,
        opened_ts: 1_796_400_000,
        realized_pnl_e6: 0,
        partial_liq_count: 0,
        adl_count: 0,
        bump: 250,
    };

    // Case A: Critical positive equity (2.5% = $25 <= $30 penalty floor) -> Full Liq, 0 bad debt
    match plan_active_liquidation(&pos, 325_000_000, &cfg).unwrap() {
        LiquidationPlan::Full {
            close_size_e6,
            bounty_e6,
            to_insurance_e6,
            bad_debt_e6,
            ..
        } => {
            assert_eq!(close_size_e6, 1_000_000_000);
            assert_eq!(bounty_e6, 12_500_000); // min(20, 25/2)
            assert_eq!(to_insurance_e6 + bounty_e6, 200_000_000);
            assert_eq!(bad_debt_e6, 0);
        }
        other => panic!("Expected Full liquidation at critical equity, got {:?}", other),
    }

    // Case B: Deep insolvency (mark = 0.25 -> raw_pnl = -$250, equity = -$50) -> Full Liq + explicit bad_debt_e6!
    match plan_active_liquidation(&pos, 250_000_000, &cfg).unwrap() {
        LiquidationPlan::Full {
            bounty_e6,
            to_insurance_e6,
            bad_debt_e6,
            ..
        } => {
            assert_eq!(bounty_e6, 2_000_000); // 1% of collateral
            assert_eq!(to_insurance_e6, 198_000_000);
            assert_eq!(bad_debt_e6, 52_000_000); // 250 - 198 = 52 explicit bad debt!
        }
        other => panic!("Expected Full liquidation on insolvency, got {:?}", other),
    }
}

// ============================================================================
// TEST 13: RT-D OI Caps, Global Net Skew Cap & 50% Risk-Reducing Fee Discount
// ============================================================================

#[test]
fn test_13_rt_d_oi_caps_global_skew_cap_and_risk_reducing_discount() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(40);
    let t1 = bank.create_funded_wallet(41);
    let t2 = bank.create_funded_wallet(42);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (t1_u, _) = UserAccount::pda(&pid, &t1);
    let (t2_u, _) = UserAccount::pda(&pid, &t2);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 4);
    bank.faucet(t1, 3);
    bank.faucet(t2, 3);

    // Market 0 with small L0 = $500 => market skew cap = 2*L = $1,000, total OI cap = 4*L = $2,000
    let mkt0 = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 86_400 * 7,
        500_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (t1_p0, _) = PerpPosition::pda(&pid, &mkt0, &t1);
    let (t2_p0, _) = PerpPosition::pda(&pid, &mkt0, &t2);

    // Opening $1,050 Long exceeds 2*L = $1,000 market skew cap -> OiCapExceeded!
    assert_eq!(
        bank.execute(
            &[
                (t1, true, true),
                (config_pda, false, true),
                (t1_u, false, true),
                (mkt0, false, true),
                (t1_p0, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_LONG_YES,
                collateral_e6: 210_000_000,
                leverage_bps: 50_000, // $1,050
                limit_prob_e9: 0,
            },
        )
        .unwrap_err(),
        PulseError::OiCapExceeded.into()
    );

    // Opening $1,000 Long succeeds (pays full 10 bps = $1.00 fee)
    let t1_bal_before = bank.get_user(&t1).usdc_balance;
    bank.execute(
        &[
            (t1, true, true),
            (config_pda, false, true),
            (t1_u, false, true),
            (mkt0, false, true),
            (t1_p0, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000, // $1,000
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    assert_eq!(t1_bal_before - bank.get_user(&t1).usdc_balance, 201_000_000);

    // Counterbalancing $1,000 Short REDUCES net skew 1000 -> 0 and pays 50% fee discount ($0.50)!
    let t2_bal_before = bank.get_user(&t2).usdc_balance;
    bank.execute(
        &[
            (t2, true, true),
            (config_pda, false, true),
            (t2_u, false, true),
            (mkt0, false, true),
            (t2_p0, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000, // $1,000
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    assert_eq!(
        t2_bal_before - bank.get_user(&t2).usdc_balance,
        200_500_000,
        "Risk-reducing open must receive 50% perp fee discount!"
    );
    assert_eq!(bank.get_config().global_net_perp_oi_e6, 0);

    // Adding even $10 more now hits total OI cap 4*L = $2,000 -> OiCapExceeded!
    assert_eq!(
        bank.execute(
            &[
                (t1, true, true),
                (config_pda, false, true),
                (t1_u, false, true),
                (mkt0, false, true),
                (t1_p0, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_LONG_YES,
                collateral_e6: 10_000_000,
                leverage_bps: 10_000,
                limit_prob_e9: 0,
            },
        )
        .unwrap_err(),
        PulseError::OiCapExceeded.into()
    );

    // Market 1 with large L0 = $40,000 => 2*L = $80k, but global net skew cap = 50% of $100k = $50k!
    let mkt1 = bank.create_market(
        admin,
        1,
        105_000_000_000,
        start_ts + 86_400 * 7,
        40_000_000_000,
        500_000_000,
        BTC_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (t1_p1, _) = PerpPosition::pda(&pid, &mkt1, &t1);
    // Attempting $55,000 Long ($11k @ 5x) breaches global 50% insurance skew cap ($50k) -> OiCapExceeded!
    assert_eq!(
        bank.execute(
            &[
                (t1, true, true),
                (config_pda, false, true),
                (t1_u, false, true),
                (mkt1, false, true),
                (t1_p1, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_LONG_YES,
                collateral_e6: 11_000_000_000,
                leverage_bps: 50_000, // $55,000 > $50,000 global cap
                limit_prob_e9: 0,
            },
        )
        .unwrap_err(),
        PulseError::OiCapExceeded.into()
    );
}

// ============================================================================
// TEST 14: RT-D Pause Gating, Bad Debt Open Block & O(1) AdlDeleveragePerp
// ============================================================================

#[test]
fn test_14_rt_d_pause_gating_and_adl_deleverage_perp() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(45);
    let winner = bank.create_funded_wallet(46);
    let loser = bank.create_funded_wallet(47);
    let whale = bank.create_funded_wallet(48);
    let keeper = bank.create_funded_wallet(49);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (win_u, _) = UserAccount::pda(&pid, &winner);
    let (los_u, _) = UserAccount::pda(&pid, &loser);
    let (w_u, _) = UserAccount::pda(&pid, &whale);
    let (k_u, _) = UserAccount::pda(&pid, &keeper);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(winner, 2);
    bank.faucet(loser, 2);
    bank.faucet(whale, 5);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 86_400 * 7,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (win_perp, _) = PerpPosition::pda(&pid, &mkt, &winner);
    let (los_perp, _) = PerpPosition::pda(&pid, &mkt, &loser);
    let (w_spot, _) = SpotPosition::pda(&pid, &mkt, &whale);

    // Winner opens 5x Long ($1,000 coll -> $5,000 size), Loser opens 5x Short ($200 coll -> $1,000 size)
    bank.execute(
        &[
            (winner, true, true),
            (config_pda, false, true),
            (win_u, false, true),
            (mkt, false, true),
            (win_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 1_000_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    bank.execute(
        &[
            (loser, true, true),
            (config_pda, false, true),
            (los_u, false, true),
            (mkt, false, true),
            (los_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // ADL before bad debt is REJECTED with AdlNotTriggered!
    assert_eq!(
        bank.execute(
            &[
                (keeper, true, true),
                (config_pda, false, true),
                (mkt, false, true),
                (win_perp, false, true),
                (win_u, false, true),
            ],
            &PulseInstruction::AdlDeleveragePerp,
        )
        .unwrap_err(),
        PulseError::AdlNotTriggered.into()
    );

    // Pause blocks SwapSpot & risk-increasing OpenOrModifyPerp, while ClosePerp stays allowed
    bank.execute(
        &[(admin, true, true), (config_pda, false, true)],
        &PulseInstruction::SetProtocolPaused { paused: 1 },
    )
    .unwrap();
    assert_eq!(
        bank.execute(
            &[
                (whale, true, true),
                (config_pda, false, true),
                (w_u, false, true),
                (mkt, false, true),
                (w_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::SwapSpot {
                is_buy: 1,
                outcome: OUTCOME_YES,
                amount_in_e6: 100_000_000,
                min_amount_out_e6: 1,
            },
        )
        .unwrap_err(),
        PulseError::ProtocolPaused.into()
    );
    bank.execute(
        &[(admin, true, true), (config_pda, false, true)],
        &PulseInstruction::SetProtocolPaused { paused: 0 },
    )
    .unwrap();

    // Whale pumps YES sharply (0.50 -> ~0.82+) and warps so EWMA catches up -> Loser Short deeply insolvent!
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 10_000_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    bank.warp(1_200);
    bank.execute(
        &[(keeper, true, true), (mkt, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 195_000_000,
            oracle_fair_prob_e9: 820_000_000,
        },
    )
    .unwrap();

    // Liquidate deeply insolvent Loser Short -> accrues explicit cfg.bad_debt_e6 > 0!
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (los_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::LiquidatePerp,
    )
    .unwrap();
    let bad_debt_before = bank.get_config().bad_debt_e6;
    assert!(bad_debt_before > 0, "Insolvent liquidation must record bad debt!");
    assert!(is_adl_active(&bank.get_config()));

    // Risk-increasing open is BLOCKED while ADL active!
    assert_eq!(
        bank.execute(
            &[
                (winner, true, true),
                (config_pda, false, true),
                (win_u, false, true),
                (mkt, false, true),
                (win_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_LONG_YES,
                collateral_e6: 50_000_000,
                leverage_bps: 20_000,
                limit_prob_e9: 0,
            },
        )
        .unwrap_err(),
        PulseError::AdlModeActive.into()
    );

    // Permissionless AdlDeleveragePerp on profitable heavy-side Winner Long:
    // closes 50%, returns FULL proportional collateral ($500) + net profit after curing bad_debt!
    let win_pos_before = bank.get_perp(0, &winner);
    let mkt_pre_adl = bank.get_market(0);
    let (_, _, funding_pnl) = compute_perp_equity(
        &win_pos_before,
        mkt_pre_adl.ewma_mark_prob_e9,
        mkt_pre_adl.cum_funding_e9,
    )
    .unwrap();
    let expected_post_funding_coll =
        ((win_pos_before.collateral_e6 as i128) + funding_pnl) as u64;
    let expected_half_coll = expected_post_funding_coll / 2;

    let win_bal_before = bank.get_user(&winner).usdc_balance;
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (mkt, false, true),
            (win_perp, false, true),
            (win_u, false, true),
        ],
        &PulseInstruction::AdlDeleveragePerp,
    )
    .unwrap();

    let win_pos_after = bank.get_perp(0, &winner);
    let win_bal_after = bank.get_user(&winner).usdc_balance;
    assert_eq!(win_pos_after.size_e6, 2_500_000_000);
    assert_eq!(
        win_pos_after.collateral_e6,
        expected_post_funding_coll - expected_half_coll
    );
    assert_eq!(
        bank.get_config().total_locked_perp_collateral_e6,
        win_pos_after.collateral_e6
    );
    assert_eq!(win_pos_after.adl_count, 1);
    assert_eq!(bank.get_user(&winner).total_adl_events, 1);
    assert!(
        win_bal_after > win_bal_before + expected_half_coll,
        "ADL must return 100% of released collateral + remaining profit (never tax collateral!)"
    );
    assert_eq!(
        bank.get_config().bad_debt_e6,
        0,
        "Bad debt cleanly cured out of ADL excess profit!"
    );
}

// ============================================================================
// TEST 15: RT-D Loser-Before-Winner Sweep, Spot Vault Isolation & Pro-Rata ADL
// ============================================================================

#[test]
fn test_15_rt_d_loser_before_winner_sweep_and_spot_vault_isolation() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 7200;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(50);
    let win_long = bank.create_funded_wallet(51);
    let lose_short_bad = bank.create_funded_wallet(52);
    let lose_short_solv = bank.create_funded_wallet(53);
    let spot_buyer = bank.create_funded_wallet(54);
    let keeper = bank.create_funded_wallet(55);

    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (wl_u, _) = UserAccount::pda(&pid, &win_long);
    let (lsb_u, _) = UserAccount::pda(&pid, &lose_short_bad);
    let (lss_u, _) = UserAccount::pda(&pid, &lose_short_solv);
    let (sb_u, _) = UserAccount::pda(&pid, &spot_buyer);
    let (k_u, _) = UserAccount::pda(&pid, &keeper);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(win_long, 1);
    bank.faucet(lose_short_bad, 1);
    bank.faucet(lose_short_solv, 1);
    bank.faucet(spot_buyer, 1);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        expiry_ts,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (wl_spot, _) = SpotPosition::pda(&pid, &mkt, &win_long);
    let (wl_perp, _) = PerpPosition::pda(&pid, &mkt, &win_long);
    let (lsb_perp, _) = PerpPosition::pda(&pid, &mkt, &lose_short_bad);
    let (lss_spot, _) = SpotPosition::pda(&pid, &mkt, &lose_short_solv);
    let (lss_perp, _) = PerpPosition::pda(&pid, &mkt, &lose_short_solv);
    let (sb_spot, _) = SpotPosition::pda(&pid, &mkt, &spot_buyer);

    // Spot buyer buys $300 YES
    bank.execute(
        &[
            (spot_buyer, true, true),
            (config_pda, false, true),
            (sb_u, false, true),
            (mkt, false, true),
            (sb_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 300_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();

    // Winning Long: 5x ($200 coll -> $1,000 size)
    bank.execute(
        &[
            (win_long, true, true),
            (config_pda, false, true),
            (wl_u, false, true),
            (mkt, false, true),
            (wl_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // Underwater Losing Short: 5x ($200 coll -> $1,000 size; at P=1.0 loses ~$500 -> bad debt!)
    bank.execute(
        &[
            (lose_short_bad, true, true),
            (config_pda, false, true),
            (lsb_u, false, true),
            (mkt, false, true),
            (lsb_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // Solvent Losing Short: 1x ($400 coll -> $400 size; at P=1.0 loses ~$200, keeps ~$200 equity!)
    bank.execute(
        &[
            (lose_short_solv, true, true),
            (config_pda, false, true),
            (lss_u, false, true),
            (mkt, false, true),
            (lss_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 400_000_000,
            leverage_bps: 10_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // Resolve YES via Pyth
    bank.now_ts = expiry_ts + 20;
    let pyth_acc = Pubkey::new_from_array([0x88; 32]);
    bank.put_account(
        pyth_acc,
        PYTH_RECEIVER_PROGRAM_ID,
        build_pyth_price_update_v2(
            SOL_FEED_ID,
            VERIFICATION_LEVEL_FULL,
            180_00000000,
            20_000000,
            -8,
            expiry_ts + 10,
            expiry_ts - 5,
            300_000_999,
        ),
    );
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (pyth_acc, false, false),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::ResolveMarketPyth,
    )
    .unwrap();
    assert_eq!(bank.get_market(0).unresolved_losing_oi_e6, 1_400_000_000);

    // 1. Spot buyer claims IMMEDIATELY (100% isolated from unswept losers!)
    let sb_yes = bank.get_spot(0, &spot_buyer).yes_shares_e6;
    let sb_bal_before = bank.get_user(&spot_buyer).usdc_balance;
    bank.execute(
        &[
            (spot_buyer, true, true),
            (config_pda, false, true),
            (sb_u, false, true),
            (mkt, false, true),
            (sb_spot, false, true),
        ],
        &PulseInstruction::ClaimSettled,
    )
    .unwrap();
    assert_eq!(
        bank.get_user(&spot_buyer).usdc_balance,
        sb_bal_before + sb_yes,
        "Spot payout 100% isolated from perp losers!"
    );

    // 2. Winning Long perp is BLOCKED with LosersNotSwept while unresolved_losing_oi_e6 > 0!
    assert_eq!(
        bank.execute(
            &[
                (win_long, true, true),
                (config_pda, false, true),
                (wl_u, false, true),
                (mkt, false, true),
                (wl_spot, false, true),
                (wl_perp, false, true),
            ],
            &PulseInstruction::ClaimSettled,
        )
        .unwrap_err(),
        PulseError::LosersNotSwept.into()
    );

    // 3. Keeper sweeps underwater losing short AND solvent losing short via Tag 9 LiquidatePerp!
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (lsb_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::LiquidatePerp,
    )
    .unwrap();
    assert!(bank.get_config().bad_debt_e6 > 0);
    assert_eq!(bank.get_market(0).unresolved_losing_oi_e6, 400_000_000);

    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (lss_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::LiquidatePerp,
    )
    .unwrap();
    assert_eq!(bank.get_market(0).unresolved_losing_oi_e6, 0);

    // Solvent loser still has preserved collateral (~$200) and reclaims it cleanly via ClaimSettled!
    let preserved_coll = bank.get_perp(0, &lose_short_solv).collateral_e6;
    assert!(preserved_coll > 150_000_000);
    let lss_bal_before = bank.get_user(&lose_short_solv).usdc_balance;
    bank.execute(
        &[
            (lose_short_solv, true, true),
            (config_pda, false, true),
            (lss_u, false, true),
            (mkt, false, true),
            (lss_spot, false, true),
            (lss_perp, false, true),
        ],
        &PulseInstruction::ClaimSettled,
    )
    .unwrap();
    assert_eq!(
        bank.get_user(&lose_short_solv).usdc_balance,
        lss_bal_before + preserved_coll
    );

    // 4. Winning Long perp now claims cleanly with O(1) pro-rata ADL haircut strictly on profit (collateral untouched!)
    let wl_bal_before = bank.get_user(&win_long).usdc_balance;
    bank.execute(
        &[
            (win_long, true, true),
            (config_pda, false, true),
            (wl_u, false, true),
            (mkt, false, true),
            (wl_spot, false, true),
            (wl_perp, false, true),
        ],
        &PulseInstruction::ClaimSettled,
    )
    .unwrap();
    let wl_payout = bank.get_user(&win_long).usdc_balance - wl_bal_before;
    assert!(
        wl_payout > 200_000_000,
        "Winner keeps 100% collateral + net profit after bad-debt haircut!"
    );
    assert_eq!(bank.get_config().bad_debt_e6, 0);
    assert_eq!(bank.get_config().total_locked_perp_collateral_e6, 0);
}

// ============================================================================
// TEST 16: Zero-Copy 134-Byte Pyth PriceUpdateV2 Parsing & All Negative Rejects
// ============================================================================

#[test]
fn test_16_pyth_price_update_v2_parsing_and_all_rejections() {
    let now_ts: i64 = 1_796_500_000;
    let expiry_ts: i64 = now_ts - 10;

    // Valid SOL / BTC / ETH 134-byte fixtures (expo = -8, VerificationLevel::Full = 1)
    let sol_raw = build_pyth_price_update_v2(
        SOL_FEED_ID,
        VERIFICATION_LEVEL_FULL,
        168_42500000,
        42_000000,
        -8,
        now_ts - 5,
        now_ts - 15,
        310_000_001,
    );
    let sol = parse_price_update_v2_bytes(&sol_raw, &SOL_FEED_ID, now_ts).unwrap();
    assert_eq!(sol.price_e6, 168_425_000);
    assert_eq!(sol.conf_e6, 420_000);
    assert_eq!(sol.prev_publish_time, now_ts - 15);
    assert_eq!(sol.posted_slot, 310_000_001);

    let btc_raw = build_pyth_price_update_v2(
        BTC_FEED_ID,
        VERIFICATION_LEVEL_FULL,
        105_432_12000000,
        150_00000000,
        -8,
        now_ts - 2,
        now_ts - 12,
        310_000_002,
    );
    let btc = parse_price_update_v2_bytes(&btc_raw, &BTC_FEED_ID, now_ts).unwrap();
    assert_eq!(btc.price_e6, 105_432_120_000);

    let eth_raw = build_pyth_price_update_v2(
        ETH_FEED_ID,
        VERIFICATION_LEVEL_FULL,
        3_850_50000000,
        2_50000000,
        -8,
        now_ts - 3,
        now_ts - 13,
        310_000_003,
    );
    let eth = parse_price_update_v2_bytes(&eth_raw, &ETH_FEED_ID, now_ts).unwrap();
    assert_eq!(eth.price_e6, 3_850_500_000);

    // Reject Partial == 0
    let partial = build_pyth_price_update_v2(
        SOL_FEED_ID,
        0,
        168_00000000,
        10_000000,
        -8,
        now_ts - 5,
        now_ts - 15,
        1,
    );
    assert_eq!(
        parse_price_update_v2_bytes(&partial, &SOL_FEED_ID, now_ts).unwrap_err(),
        PulseError::InvalidOracleAccount.into()
    );

    // Reject wrong discriminator
    let mut bad_disc = sol_raw.clone();
    bad_disc[0] ^= 0xFF;
    assert_eq!(
        parse_price_update_v2_bytes(&bad_disc, &SOL_FEED_ID, now_ts).unwrap_err(),
        PulseError::InvalidOracleAccount.into()
    );

    // Reject truncated account (< 133 B)
    assert_eq!(
        parse_price_update_v2_bytes(&sol_raw[..132], &SOL_FEED_ID, now_ts).unwrap_err(),
        PulseError::InvalidOracleAccount.into()
    );

    // Reject wrong feed_id
    assert_eq!(
        parse_price_update_v2_bytes(&sol_raw, &BTC_FEED_ID, now_ts).unwrap_err(),
        PulseError::InvalidOracleAccount.into()
    );

    // Reject non-positive price & bad expo
    let zero_px = build_pyth_price_update_v2(SOL_FEED_ID, 1, 0, 1, -8, now_ts, now_ts, 1);
    assert_eq!(
        parse_price_update_v2_bytes(&zero_px, &SOL_FEED_ID, now_ts).unwrap_err(),
        PulseError::InvalidOracleAccount.into()
    );
    let bad_expo = build_pyth_price_update_v2(SOL_FEED_ID, 1, 100, 1, -13, now_ts, now_ts, 1);
    assert_eq!(
        parse_price_update_v2_bytes(&bad_expo, &SOL_FEED_ID, now_ts).unwrap_err(),
        PulseError::InvalidOracleAccount.into()
    );

    // Reject confidence > 200 bps (2.01% = 201 bps)
    let wide_conf = build_pyth_price_update_v2(
        SOL_FEED_ID,
        1,
        100_00000000,
        2_01000000,
        -8,
        now_ts - 5,
        now_ts - 10,
        1,
    );
    assert_eq!(
        parse_price_update_v2_bytes(&wide_conf, &SOL_FEED_ID, now_ts).unwrap_err(),
        PulseError::OracleConfidenceTooWide.into()
    );

    // Reject forward clock skew (> now_ts + 30)
    let future_px = build_pyth_price_update_v2(
        SOL_FEED_ID,
        1,
        168_00000000,
        10_000000,
        -8,
        now_ts + 31,
        now_ts,
        1,
    );
    assert_eq!(
        parse_price_update_v2_bytes(&future_px, &SOL_FEED_ID, now_ts).unwrap_err(),
        PulseError::OraclePriceStale.into()
    );

    // Settlement two-tier liveness window checks (unique expiry-crossing Tier-1 + 30s Tier-2)
    // Pre-expiry clock
    assert_eq!(
        validate_settlement_window(expiry_ts + 1, expiry_ts - 5, expiry_ts, expiry_ts - 1)
            .unwrap_err(),
        PulseError::MarketNotExpired.into()
    );
    // Pre-expiry publish_time
    assert_eq!(
        validate_settlement_window(expiry_ts - 1, expiry_ts - 10, expiry_ts, expiry_ts + 5)
            .unwrap_err(),
        PulseError::InvalidSettlementWindow.into()
    );
    // Tier 1 valid unique expiry-crossing update (prev_publish_time < expiry_ts <= publish_time)
    validate_settlement_window(expiry_ts + 5, expiry_ts - 5, expiry_ts, expiry_ts + 10).unwrap();
    // Tier 2 stale (> 30s old after expiry + 600, non-crossing)
    assert_eq!(
        validate_settlement_window(expiry_ts + 900, expiry_ts + 895, expiry_ts, expiry_ts + 1000)
            .unwrap_err(),
        PulseError::OraclePriceStale.into()
    );
    // Tier 2 fresh (<= 30s old after expiry + 600)
    validate_settlement_window(expiry_ts + 980, expiry_ts + 975, expiry_ts, expiry_ts + 1000)
        .unwrap();
}

// ============================================================================
// TEST 17: Admin 24h Emergency Lock on Pyth Markets & Wrong-Owner Oracle Reject
// ============================================================================

#[test]
fn test_17_pyth_wrong_owner_reject_and_admin_24h_lock() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 3600;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(60);
    let caller = bank.create_funded_wallet(61);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (c_u, _) = UserAccount::pda(&pid, &caller);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        expiry_ts,
        5_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        3_000_000, // $3 bounty escrowed
    );

    // Admin resolve pre-expiry -> MarketNotExpired
    assert_eq!(
        bank.execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (mkt, false, true),
            ],
            &PulseInstruction::ResolveMarket {
                outcome: STATUS_RESOLVED_YES,
                settled_spot_e6: 170_000_000,
            },
        )
        .unwrap_err(),
        PulseError::MarketNotExpired.into()
    );

    // Admin resolve 1 hour post-expiry (< 24h) on Pyth market -> PythResolutionRequired!
    bank.now_ts = expiry_ts + 3600;
    assert_eq!(
        bank.execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (mkt, false, true),
            ],
            &PulseInstruction::ResolveMarket {
                outcome: STATUS_RESOLVED_YES,
                settled_spot_e6: 170_000_000,
            },
        )
        .unwrap_err(),
        PulseError::PythResolutionRequired.into()
    );

    // Fake Pyth account owned by non-Pyth program -> InvalidOracleAccount!
    let fake_pyth = Pubkey::new_from_array([0xAA; 32]);
    bank.put_account(
        fake_pyth,
        pid, // WRONG OWNER!
        build_pyth_price_update_v2(
            SOL_FEED_ID,
            VERIFICATION_LEVEL_FULL,
            170_00000000,
            10_000000,
            -8,
            bank.now_ts - 10,
            bank.now_ts - 20,
            1,
        ),
    );
    assert_eq!(
        bank.execute(
            &[
                (caller, true, true),
                (config_pda, false, true),
                (c_u, false, true),
                (mkt, false, true),
                (fake_pyth, false, false),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::ResolveMarketPyth,
        )
        .unwrap_err(),
        PulseError::InvalidOracleAccount.into()
    );

    // Admin resolve >= 24h post-expiry succeeds & sweeps unused $3 bounty to insurance vault!
    let ins_before = bank.get_config().insurance_vault_usdc;
    bank.now_ts = expiry_ts + EMERGENCY_GRACE_SECS;
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (mkt, false, true),
        ],
        &PulseInstruction::ResolveMarket {
            outcome: STATUS_RESOLVED_NO,
            settled_spot_e6: 150_000_000,
        },
    )
    .unwrap();
    assert_eq!(bank.get_market(0).status, STATUS_RESOLVED_NO);
    assert_eq!(bank.get_market(0).ewma_mark_prob_e9, 0);
    assert_eq!(bank.get_market(0).last_prob_e9, 0);
    assert_eq!(bank.get_market(0).settlement_bounty_e6, 0);
    assert_eq!(bank.get_config().insurance_vault_usdc, ins_before + 3_000_000);
}

// ============================================================================
// TEST 18: CrankFundingAndOracle Decoupled From Stale Devnet Pyth (> 120s)
// ============================================================================

#[test]
fn test_18_crank_decoupled_from_stale_pyth() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);

    let admin = bank.create_funded_wallet(62);
    let keeper = bank.create_funded_wallet(63);
    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 86_400 * 7,
        10_000_000_000,
        550_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );

    bank.warp(86_400);
    // Attach a stale Pyth account (163 seconds old, matching live Devnet observations!)
    let stale_pyth = Pubkey::new_from_array([0x7A; 32]);
    bank.put_account(
        stale_pyth,
        PYTH_RECEIVER_PROGRAM_ID,
        build_pyth_price_update_v2(
            SOL_FEED_ID,
            VERIFICATION_LEVEL_FULL,
            166_00000000,
            10_000000,
            -8,
            bank.now_ts - 163,
            bank.now_ts - 200,
            1,
        ),
    );
    let l_before = bank.get_market(0).l_active_e6;
    bank.execute(
        &[
            (keeper, true, true),
            (mkt, false, true),
            (stale_pyth, false, false),
        ],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 164_000_000,
            oracle_fair_prob_e9: 520_000_000,
        },
    )
    .unwrap();
    assert!(
        bank.get_market(0).l_active_e6 < l_before,
        "L(t) decay must proceed even when Pyth account is stale (>120s)!"
    );
}

// ============================================================================
// TEST 19: MasterChef HarvestShelteredUsdc (0 Pre-Deposit, 0 Impact, 0 Final Vault)
// ============================================================================

#[test]
fn test_19_masterchef_harvest_zero_pre_deposit_and_full_lifecycle_solvency() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 86_400 * 10;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let lp1 = bank.create_funded_wallet(70);
    let lp2 = bank.create_funded_wallet(71);
    let trader = bank.create_funded_wallet(72);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (lp1_u, _) = UserAccount::pda(&pid, &lp1);
    let (lp2_u, _) = UserAccount::pda(&pid, &lp2);
    let (t_u, _) = UserAccount::pda(&pid, &trader);

    bank.init_default_config(lp1, 20_000_000_000);
    bank.faucet(lp1, 2);
    bank.faucet(lp2, 2);
    bank.faucet(trader, 2);

    let mkt = bank.create_market(
        lp1,
        0,
        165_000_000,
        expiry_ts,
        10_000_000_000,
        500_000_000,
        [0u8; 32], // non-Pyth manual market for direct expiry settlement test
        60,
        2_500_000,
        0,
    );
    let (lp1_spot, _) = SpotPosition::pda(&pid, &mkt, &lp1);
    let (lp2_spot, _) = SpotPosition::pda(&pid, &mkt, &lp2);
    let (t_spot, _) = SpotPosition::pda(&pid, &mkt, &trader);

    // Warp 3 days & swap -> LP1 accrues large sheltered USDC from L(t) decay + swap fees!
    bank.warp(3 * 86_400);
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 1_000_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    assert!(bank.get_market(0).sheltered_usdc_e6 > 500_000_000);

    // LP2 deposits $2,000 AFTER sheltered USDC already accumulated (zero dead-cash dilution!)
    let sh_before_lp2 = bank.get_market(0).sheltered_usdc_e6;
    bank.execute(
        &[
            (lp2, true, true),
            (config_pda, false, false),
            (lp2_u, false, true),
            (mkt, false, true),
            (lp2_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::AddLiquidity {
            usdc_amount_e6: 2_000_000_000,
            min_lp_shares: 1,
        },
    )
    .unwrap();
    // Sheltered USDC stays essentially unchanged (<= +1 dust micro-USDC), NOT diluted by dead cash!
    assert!(bank.get_market(0).sheltered_usdc_e6 <= sh_before_lp2 + 2);

    // LP2 attempts immediate harvest -> MUST fail with NothingToClaim (0 pre-deposit harvest!)
    assert_eq!(
        bank.execute(
            &[
                (lp2, true, true),
                (lp2_u, false, true),
                (mkt, false, true),
                (lp2_spot, false, true),
            ],
            &PulseInstruction::HarvestShelteredUsdc,
        )
        .unwrap_err(),
        PulseError::NothingToClaim.into()
    );

    // LP1 harvests full historical sheltered USDC with ZERO curve impact!
    let m_pre_h = bank.get_market(0);
    let lp1_bal_pre = bank.get_user(&lp1).usdc_balance;
    bank.execute(
        &[
            (lp1, true, true),
            (lp1_u, false, true),
            (mkt, false, true),
            (lp1_spot, false, true),
        ],
        &PulseInstruction::HarvestShelteredUsdc,
    )
    .unwrap();
    let m_post_h = bank.get_market(0);
    assert_eq!(m_post_h.x_yes_e6, m_pre_h.x_yes_e6);
    assert_eq!(m_post_h.y_no_e6, m_pre_h.y_no_e6);
    assert_eq!(m_post_h.last_prob_e9, m_pre_h.last_prob_e9);
    assert!(bank.get_user(&lp1).usdc_balance > lp1_bal_pre + 500_000_000);

    // Another swap generates fresh fees for BOTH LP1 & LP2
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_NO,
            amount_in_e6: 500_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    // Now LP2 CAN harvest their pro-rata share!
    bank.execute(
        &[
            (lp2, true, true),
            (lp2_u, false, true),
            (mkt, false, true),
            (lp2_spot, false, true),
        ],
        &PulseInstruction::HarvestShelteredUsdc,
    )
    .unwrap();

    // Resolve at expiry & claim all -> vault_usdc_e6 == 0 exact!
    bank.now_ts = expiry_ts;
    bank.execute(
        &[
            (lp1, true, true),
            (config_pda, false, true),
            (mkt, false, true),
        ],
        &PulseInstruction::ResolveMarket {
            outcome: STATUS_RESOLVED_YES,
            settled_spot_e6: 170_000_000,
        },
    )
    .unwrap();
    for &(w, u, s) in &[(lp2, lp2_u, lp2_spot), (lp1, lp1_u, lp1_spot), (trader, t_u, t_spot)] {
        bank.execute(
            &[
                (w, true, true),
                (config_pda, false, true),
                (u, false, true),
                (mkt, false, true),
                (s, false, true),
            ],
            &PulseInstruction::ClaimSettled,
        )
        .unwrap();
    }
    assert_eq!(bank.get_market(0).vault_usdc_e6, 0);
    assert_eq!(bank.get_market(0).total_lp_shares, 0);
}

// ============================================================================
// TEST 20: Weighted Entry Conservative Rounding & PDA Defense-in-Depth
// ============================================================================

#[test]
fn test_20_weighted_entry_conservative_rounding_and_pda_defense_in_depth() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(80);
    let long_u_w = bank.create_funded_wallet(81);
    let short_u_w = bank.create_funded_wallet(82);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (lu, _) = UserAccount::pda(&pid, &long_u_w);
    let (su, _) = UserAccount::pda(&pid, &short_u_w);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(long_u_w, 1);
    bank.faucet(short_u_w, 1);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 86_400 * 7,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (l_perp, _) = PerpPosition::pda(&pid, &mkt, &long_u_w);
    let (s_perp, _) = PerpPosition::pda(&pid, &mkt, &short_u_w);

    // Open Long $100 @ 1x, then add $200 @ 1x (different skew spread => non-divisible numerator -> tests ceil!)
    bank.execute(
        &[
            (long_u_w, true, true),
            (config_pda, false, true),
            (lu, false, true),
            (mkt, false, true),
            (l_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 100_000_000,
            leverage_bps: 10_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let e1_long = bank.get_perp(0, &long_u_w).entry_prob_e9;
    bank.execute(
        &[
            (long_u_w, true, true),
            (config_pda, false, true),
            (lu, false, true),
            (mkt, false, true),
            (l_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 10_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let e2_long = bank.get_perp(0, &long_u_w).entry_prob_e9;
    let fill2_long = compute_dual_fill_prob(
        500_000_000,
        500_000_000,
        10_000_000_000,
        true,
        true,
        300_000_000,
    )
    .unwrap();
    let expected_long_ceil = ((100_000_000u128 * e1_long as u128
        + 200_000_000u128 * fill2_long as u128)
        .div_ceil(300_000_000)) as u64;
    assert_eq!(e2_long, expected_long_ceil, "Long add must round CEIL!");

    // Open Short $300 @ 1x then add $200 @ 1x (floor rounding!)
    bank.execute(
        &[
            (short_u_w, true, true),
            (config_pda, false, true),
            (su, false, true),
            (mkt, false, true),
            (s_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 300_000_000,
            leverage_bps: 10_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let e1_short = bank.get_perp(0, &short_u_w).entry_prob_e9;
    bank.execute(
        &[
            (short_u_w, true, true),
            (config_pda, false, true),
            (su, false, true),
            (mkt, false, true),
            (s_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 10_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let e2_short = bank.get_perp(0, &short_u_w).entry_prob_e9;
    let fill2_short = compute_dual_fill_prob(
        500_000_000,
        500_000_000,
        10_000_000_000,
        false,
        true,
        200_000_000,
    )
    .unwrap();
    let expected_short_floor = ((300_000_000u128 * e1_short as u128
        + 200_000_000u128 * fill2_short as u128)
        / 500_000_000) as u64;
    assert_eq!(e2_short, expected_short_floor, "Short add must round FLOOR!");

    // Defense-in-depth PDA validation directly inside PerpPosition::load (forged address!)
    let forged_pk = Pubkey::new_from_array([0xDE; 32]);
    let valid_perp_bytes = bank.accounts[&l_perp].data.clone();
    bank.put_account(forged_pk, pid, valid_perp_bytes);
    assert_eq!(
        bank.execute(
            &[
                (long_u_w, true, true),
                (config_pda, false, true),
                (lu, false, true),
                (mkt, false, true),
                (forged_pk, false, true),
            ],
            &PulseInstruction::ClosePerp { min_payout_e6: 0 },
        )
        .unwrap_err(),
        PulseError::InvalidPda.into()
    );
}

// ============================================================================
// TEST 21: Negative Security Invariants (Signers, Auth, Slippage, Leverage, Double-Claim)
// ============================================================================

#[test]
fn test_21_negative_security_invariants() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 3600;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(90);
    let attacker = bank.create_funded_wallet(91);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (admin_u, _) = UserAccount::pda(&pid, &admin);
    let (att_u, _) = UserAccount::pda(&pid, &attacker);

    // 1. Missing signer rejected
    assert_eq!(
        bank.execute(
            &[
                (admin, false, true),
                (config_pda, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::InitConfig {
                swap_fee_bps: 20,
                perp_fee_bps: 10,
                max_leverage_x: 5,
                maintenance_margin_bps: 800,
                liquidation_bounty_bps: 200,
                adl_threshold_usdc: 20_000_000_000,
            },
        )
        .unwrap_err(),
        PulseError::MissingRequiredSigner.into()
    );

    bank.init_default_config(admin, 20_000_000_000);

    // 2. Unauthorized pause rejected
    assert_eq!(
        bank.execute(
            &[(attacker, true, true), (config_pda, false, true)],
            &PulseInstruction::SetProtocolPaused { paused: 1 },
        )
        .unwrap_err(),
        PulseError::Unauthorized.into()
    );

    // 3. Faucet limit exceeded
    assert_eq!(
        bank.execute(
            &[
                (attacker, true, true),
                (att_u, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::InitAndFaucet {
                amount_e6: 10_000_000_001,
            },
        )
        .unwrap_err(),
        PulseError::FaucetLimitExceeded.into()
    );

    bank.faucet(admin, 2);
    bank.faucet(attacker, 1);
    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        expiry_ts,
        5_000_000_000,
        500_000_000,
        [0u8; 32],
        60,
        2_500_000,
        0,
    );
    let (admin_spot, _) = SpotPosition::pda(&pid, &mkt, &admin);
    let (att_spot, _) = SpotPosition::pda(&pid, &mkt, &attacker);
    let (att_perp, _) = PerpPosition::pda(&pid, &mkt, &attacker);

    // 4. Slippage violation on SwapSpot & limit_prob_e9 on OpenOrModifyPerp
    assert_eq!(
        bank.execute(
            &[
                (attacker, true, true),
                (config_pda, false, true),
                (att_u, false, true),
                (mkt, false, true),
                (att_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::SwapSpot {
                is_buy: 1,
                outcome: OUTCOME_YES,
                amount_in_e6: 100_000_000,
                min_amount_out_e6: 999_000_000,
            },
        )
        .unwrap_err(),
        PulseError::SlippageExceeded.into()
    );
    assert_eq!(
        bank.execute(
            &[
                (attacker, true, true),
                (config_pda, false, true),
                (att_u, false, true),
                (mkt, false, true),
                (att_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_LONG_YES,
                collateral_e6: 100_000_000,
                leverage_bps: 50_000,
                limit_prob_e9: 499_000_000, // tighter than fill_prob >= 0.50!
            },
        )
        .unwrap_err(),
        PulseError::SlippageExceeded.into()
    );

    // 5. Over/under leverage rejected
    for &bad_lev in &[50_001u32, 9_999u32] {
        assert_eq!(
            bank.execute(
                &[
                    (attacker, true, true),
                    (config_pda, false, true),
                    (att_u, false, true),
                    (mkt, false, true),
                    (att_perp, false, true),
                    (system_program::ID, false, false),
                ],
                &PulseInstruction::OpenOrModifyPerp {
                    direction: DIR_LONG_YES,
                    collateral_e6: 100_000_000,
                    leverage_bps: bad_lev,
                    limit_prob_e9: 0,
                },
            )
            .unwrap_err(),
            PulseError::InvalidLeverage.into()
        );
    }

    // 6. Unauthorized resolve & double claim rejected
    bank.now_ts = expiry_ts;
    assert_eq!(
        bank.execute(
            &[
                (attacker, true, true),
                (config_pda, false, true),
                (mkt, false, true),
            ],
            &PulseInstruction::ResolveMarket {
                outcome: STATUS_RESOLVED_NO,
                settled_spot_e6: 150_000_000,
            },
        )
        .unwrap_err(),
        PulseError::Unauthorized.into()
    );
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (mkt, false, true),
        ],
        &PulseInstruction::ResolveMarket {
            outcome: STATUS_RESOLVED_NO,
            settled_spot_e6: 150_000_000,
        },
    )
    .unwrap();
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (admin_u, false, true),
            (mkt, false, true),
            (admin_spot, false, true),
        ],
        &PulseInstruction::ClaimSettled,
    )
    .unwrap();
    assert_eq!(
        bank.execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (admin_u, false, true),
                (mkt, false, true),
                (admin_spot, false, true),
            ],
            &PulseInstruction::ClaimSettled,
        )
        .unwrap_err(),
        PulseError::NothingToClaim.into()
    );
}

// ============================================================================
// TEST 22: Export Full PulsePM v2 Golden Test Vectors (`program/test_vectors.json`)
// ============================================================================

#[test]
fn test_22_export_v2_golden_test_vectors_json() {
    let admin = [0x11u8; 32];
    let owner = [0x22u8; 32];
    let market_pk = [0x33u8; 32];

    let cfg = ProtocolConfig {
        tag: TAG_CONFIG,
        admin,
        market_count: 4,
        insurance_vault_usdc: INITIAL_INSURANCE_RESERVE_E6,
        total_locked_perp_collateral_e6: 1_500_000_000,
        bad_debt_e6: 0,
        adl_threshold_usdc: DEFAULT_ADL_THRESHOLD_USDC,
        global_net_perp_oi_e6: 600_000_000,
        swap_fee_bps: 20,
        perp_fee_bps: 10,
        max_leverage_x: 5,
        maintenance_margin_bps: 800,
        liquidation_bounty_bps: 200,
        liq_ins_penalty_bps: DEFAULT_LIQ_INS_PENALTY_BPS,
        target_partial_margin_bps: DEFAULT_TARGET_PARTIAL_MARGIN_BPS,
        max_skew_ins_bps: DEFAULT_MAX_SKEW_INS_BPS,
        paused: 0,
        bump: 254,
    };
    let cfg_bytes = borsh::to_vec(&cfg).unwrap();
    assert_eq!(cfg_bytes.len(), ProtocolConfig::LEN);
    assert_eq!(cfg_bytes.len(), 105);
    assert_eq!(&cfg_bytes[0..8], b"PPMCFG02");

    let usr = UserAccount {
        tag: TAG_USER,
        owner,
        usdc_balance: 9_500_000_000,
        total_faucet_claimed: 10_000_000_000,
        total_trades: 7,
        total_liquidations: 2,
        total_adl_events: 1,
        bump: 253,
    };
    let usr_bytes = borsh::to_vec(&usr).unwrap();
    assert_eq!(usr_bytes.len(), UserAccount::LEN);
    assert_eq!(usr_bytes.len(), 81);
    assert_eq!(&usr_bytes[0..8], b"PPMUSR02");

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
        pyth_feed_id: SOL_FEED_ID,
        ewma_mark_prob_e9: 521_000_000,
        last_mark_ts: 1_796_486_400,
        ewma_half_life_secs: 60,
        max_mark_vel_e9_per_sec: 2_500_000,
        acc_sheltered_per_lp_q40: 130_894_241_401u128,
        total_swaps: 42,
        total_perp_trades: 18,
        last_trade_ts: 1_796_486_395,
        settled_pyth_conf_e6: 0,
        settled_pyth_slot: 0,
        unresolved_losing_oi_e6: 0,
        settlement_bounty_e6: 5_000_000,
        status: STATUS_ACTIVE,
        bump: 252,
    };
    let mkt_bytes = borsh::to_vec(&mkt).unwrap();
    assert_eq!(mkt_bytes.len(), Market::LEN);
    assert_eq!(mkt_bytes.len(), 475);
    assert_eq!(&mkt_bytes[0..8], b"PPMMKT02");
    assert_eq!(mkt_bytes[473], STATUS_ACTIVE);
    assert_eq!(mkt_bytes[474], 252);

    let spt = SpotPosition {
        tag: TAG_SPOT,
        market: market_pk,
        owner,
        yes_shares_e6: 420_000_000,
        no_shares_e6: 150_000_000,
        lp_shares: 1_000_000_000,
        sheltered_debt_e6: 119_000_000,
        bump: 251,
    };
    let spt_bytes = borsh::to_vec(&spt).unwrap();
    assert_eq!(spt_bytes.len(), SpotPosition::LEN);
    assert_eq!(spt_bytes.len(), 105);
    assert_eq!(&spt_bytes[0..8], b"PPMSPT02");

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
        realized_pnl_e6: -12_500_000,
        partial_liq_count: 1,
        adl_count: 0,
        bump: 250,
    };
    let prp_bytes = borsh::to_vec(&prp).unwrap();
    assert_eq!(prp_bytes.len(), PerpPosition::LEN);
    assert_eq!(prp_bytes.len(), 139);
    assert_eq!(&prp_bytes[0..8], b"PPMPRP02");

    // All 17 instructions (Tags 0..16)
    let ix_samples: Vec<(&str, u8, usize, PulseInstruction)> = vec![
        ("InitConfig", 0, 18, PulseInstruction::InitConfig {
            swap_fee_bps: 20, perp_fee_bps: 10, max_leverage_x: 5,
            maintenance_margin_bps: 800, liquidation_bounty_bps: 200,
            adl_threshold_usdc: 20_000_000_000,
        }),
        ("InitAndFaucet", 1, 9, PulseInstruction::InitAndFaucet { amount_e6: 10_000_000_000 }),
        ("CreateMarket", 2, 210, PulseInstruction::CreateMarket {
            market_id: 0,
            symbol: pad_bytes("SOL-165-DEC15"),
            question: pad_bytes("Will SOL trade >= $165.00 by Dec 15, 2026 00:00 UTC?"),
            asset_code: 0,
            strike_price_e6: 165_000_000,
            expiry_ts: 1_797_292_800,
            min_tau_secs: 3600,
            initial_l0_e6: 10_000_000_000,
            initial_prob_e9: 550_000_000,
            pyth_feed_id: SOL_FEED_ID,
            ewma_half_life_secs: 60,
            max_mark_vel_e9_per_sec: 2_500_000,
            settlement_bounty_e6: 5_000_000,
        }),
        ("SwapSpot", 3, 19, PulseInstruction::SwapSpot { is_buy: 1, outcome: 0, amount_in_e6: 250_000_000, min_amount_out_e6: 200_000_000 }),
        ("AddLiquidity", 4, 17, PulseInstruction::AddLiquidity { usdc_amount_e6: 1_000_000_000, min_lp_shares: 900_000_000 }),
        ("RemoveLiquidity", 5, 17, PulseInstruction::RemoveLiquidity { lp_shares_burn: 500_000_000, min_usdc_out_e6: 400_000_000 }),
        ("OpenOrModifyPerp", 6, 22, PulseInstruction::OpenOrModifyPerp { direction: 0, collateral_e6: 100_000_000, leverage_bps: 50_000, limit_prob_e9: 560_000_000 }),
        ("ClosePerp", 7, 9, PulseInstruction::ClosePerp { min_payout_e6: 90_000_000 }),
        ("CrankFundingAndOracle", 8, 17, PulseInstruction::CrankFundingAndOracle { oracle_spot_e6: 158_420_000, oracle_fair_prob_e9: 520_000_000 }),
        ("LiquidatePerp", 9, 1, PulseInstruction::LiquidatePerp),
        ("ResolveMarket", 10, 10, PulseInstruction::ResolveMarket { outcome: 1, settled_spot_e6: 170_000_000 }),
        ("ClaimSettled", 11, 1, PulseInstruction::ClaimSettled),
        ("MintMergeCompleteSet", 12, 10, PulseInstruction::MintMergeCompleteSet { is_mint: 1, amount_e6: 250_000_000 }),
        ("HarvestShelteredUsdc", 13, 1, PulseInstruction::HarvestShelteredUsdc),
        ("ResolveMarketPyth", 14, 1, PulseInstruction::ResolveMarketPyth),
        ("AdlDeleveragePerp", 15, 1, PulseInstruction::AdlDeleveragePerp),
        ("SetProtocolPaused", 16, 2, PulseInstruction::SetProtocolPaused { paused: 1 }),
    ];

    let mut ix_json = serde_json::Map::new();
    for (name, expected_tag, expected_len, ix) in ix_samples {
        let bytes = borsh::to_vec(&ix).unwrap();
        assert_eq!(bytes[0], expected_tag);
        assert_eq!(bytes.len(), expected_len, "Wire len mismatch for {}", name);
        assert_eq!(PulseInstruction::unpack(&bytes).unwrap(), ix);
        ix_json.insert(
            name.to_string(),
            serde_json::json!({
                "tag": expected_tag,
                "len": bytes.len(),
                "hex": hex_encode(&bytes),
            }),
        );
    }

    // All 3 PPMEVT02 Events
    let ev_swap = SwapEvent {
        magic: EVENT_MAGIC,
        kind: EVENT_KIND_SWAP,
        market_id: 1,
        trader: owner,
        flags: SwapEvent::pack_flags(1, OUTCOME_YES),
        amount_in_e6: 250_000_000,
        amount_out_e6: 440_123_456,
        fee_e6: 500_000,
        spot_prob_e9: 562_000_000,
        ewma_prob_e9: 551_000_000,
        ts: 1_796_486_500,
    };
    let ev_swap_bytes = borsh::to_vec(&ev_swap).unwrap();
    assert_eq!(ev_swap_bytes.len(), SwapEvent::LEN);

    let ev_perp = PerpEvent {
        magic: EVENT_MAGIC,
        kind: EVENT_KIND_PERP,
        market_id: 1,
        trader: owner,
        action_dir: PerpEvent::pack_action_dir(PERP_ACTION_OPEN, DIR_LONG_YES),
        size_delta_e6: 500_000_000,
        fill_prob_e9: 563_500_000,
        ewma_prob_e9: 551_000_000,
        pnl_or_bounty_e6: -500_000,
        ts: 1_796_486_510,
    };
    let ev_perp_bytes = borsh::to_vec(&ev_perp).unwrap();
    assert_eq!(ev_perp_bytes.len(), PerpEvent::LEN);

    let ev_resolve = ResolveEvent {
        magic: EVENT_MAGIC,
        kind: EVENT_KIND_RESOLVE,
        market_id: 1,
        outcome: STATUS_RESOLVED_YES,
        is_pyth: 1,
        settled_spot_e6: 172_500_000,
        settled_conf_e6: 450_000,
        pyth_slot: 310_000_123,
        bounty_e6: 5_000_000,
        ts: 1_797_292_815,
    };
    let ev_resolve_bytes = borsh::to_vec(&ev_resolve).unwrap();
    assert_eq!(ev_resolve_bytes.len(), ResolveEvent::LEN);

    // Pyth PriceUpdateV2 134-byte test fixtures
    let pyth_sol_bytes = build_pyth_price_update_v2(
        SOL_FEED_ID, VERIFICATION_LEVEL_FULL, 168_42500000, 42_000000, -8,
        1_797_292_810, 1_797_292_795, 310_000_123,
    );
    let pyth_btc_bytes = build_pyth_price_update_v2(
        BTC_FEED_ID, VERIFICATION_LEVEL_FULL, 105_432_12000000, 150_00000000, -8,
        1_797_292_810, 1_797_292_795, 310_000_124,
    );
    let pyth_eth_bytes = build_pyth_price_update_v2(
        ETH_FEED_ID, VERIFICATION_LEVEL_FULL, 3_850_50000000, 2_50000000, -8,
        1_797_292_810, 1_797_292_795, 310_000_125,
    );

    // EWMA golden vectors
    let (ewma_dt0, _) = compute_ewma_mark_prob(700_000_000, 500_000_000, 1000, 5000, 1000, 60, 2_500_000).unwrap();
    let (ewma_dt10, _) = compute_ewma_mark_prob(700_000_000, 500_000_000, 1000, 5000, 1010, 60, 2_500_000).unwrap();
    let (ewma_dt60, _) = compute_ewma_mark_prob(600_000_000, 500_000_000, 1000, 5000, 1060, 60, 2_500_000).unwrap();

    // Closed-form partial liquidation golden vector (7% -> >= 12%)
    let sample_pos = PerpPosition {
        tag: TAG_PERP,
        market: market_pk,
        owner,
        is_open: 1,
        direction: DIR_LONG_YES,
        size_e6: 1_000_000_000,
        entry_prob_e9: 500_000_000,
        collateral_e6: 200_000_000,
        entry_cum_funding_e9: 0,
        opened_ts: 1_796_400_000,
        realized_pnl_e6: 0,
        partial_liq_count: 0,
        adl_count: 0,
        bump: 250,
    };
    let partial_vec = match plan_active_liquidation(&sample_pos, 370_000_000, &cfg).unwrap() {
        LiquidationPlan::Partial {
            close_size_e6,
            remaining_size_e6,
            chunk_pnl_e6,
            bounty_e6,
            ins_penalty_e6,
            new_collateral_e6,
            post_equity_e6,
        } => serde_json::json!({
            "kind": "Partial",
            "size_e6": 1_000_000_000u64,
            "entry_prob_e9": 500_000_000u64,
            "collateral_e6": 200_000_000u64,
            "ewma_mark_prob_e9": 370_000_000u64,
            "close_size_e6": close_size_e6,
            "remaining_size_e6": remaining_size_e6,
            "chunk_pnl_e6": chunk_pnl_e6,
            "bounty_e6": bounty_e6,
            "ins_penalty_e6": ins_penalty_e6,
            "new_collateral_e6": new_collateral_e6,
            "post_equity_e6": post_equity_e6,
        }),
        _ => panic!("expected Partial plan for golden vector"),
    };

    let vectors = serde_json::json!({
        "spec_version": "2.0",
        "account_sizes": {
            "ProtocolConfig": ProtocolConfig::LEN,
            "UserAccount": UserAccount::LEN,
            "Market": Market::LEN,
            "SpotPosition": SpotPosition::LEN,
            "PerpPosition": PerpPosition::LEN,
        },
        "accounts": {
            "ProtocolConfig": {
                "tag": "PPMCFG02",
                "len": cfg_bytes.len(),
                "hex": hex_encode(&cfg_bytes),
                "fields": {
                    "admin_hex": hex_encode(&admin),
                    "market_count": cfg.market_count,
                    "insurance_vault_usdc": cfg.insurance_vault_usdc,
                    "total_locked_perp_collateral_e6": cfg.total_locked_perp_collateral_e6,
                    "bad_debt_e6": cfg.bad_debt_e6,
                    "adl_threshold_usdc": cfg.adl_threshold_usdc,
                    "global_net_perp_oi_e6": cfg.global_net_perp_oi_e6,
                    "swap_fee_bps": cfg.swap_fee_bps,
                    "perp_fee_bps": cfg.perp_fee_bps,
                    "max_leverage_x": cfg.max_leverage_x,
                    "maintenance_margin_bps": cfg.maintenance_margin_bps,
                    "liquidation_bounty_bps": cfg.liquidation_bounty_bps,
                    "liq_ins_penalty_bps": cfg.liq_ins_penalty_bps,
                    "target_partial_margin_bps": cfg.target_partial_margin_bps,
                    "max_skew_ins_bps": cfg.max_skew_ins_bps,
                    "paused": cfg.paused,
                    "bump": cfg.bump,
                }
            },
            "UserAccount": {
                "tag": "PPMUSR02",
                "len": usr_bytes.len(),
                "hex": hex_encode(&usr_bytes),
                "fields": {
                    "owner_hex": hex_encode(&owner),
                    "usdc_balance": usr.usdc_balance,
                    "total_faucet_claimed": usr.total_faucet_claimed,
                    "total_trades": usr.total_trades,
                    "total_liquidations": usr.total_liquidations,
                    "total_adl_events": usr.total_adl_events,
                    "bump": usr.bump,
                }
            },
            "Market": {
                "tag": "PPMMKT02",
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
                    "pyth_feed_id_hex": hex_encode(&mkt.pyth_feed_id),
                    "ewma_mark_prob_e9": mkt.ewma_mark_prob_e9,
                    "last_mark_ts": mkt.last_mark_ts,
                    "ewma_half_life_secs": mkt.ewma_half_life_secs,
                    "max_mark_vel_e9_per_sec": mkt.max_mark_vel_e9_per_sec,
                    "acc_sheltered_per_lp_q40": mkt.acc_sheltered_per_lp_q40.to_string(),
                    "total_swaps": mkt.total_swaps,
                    "total_perp_trades": mkt.total_perp_trades,
                    "last_trade_ts": mkt.last_trade_ts,
                    "settled_pyth_conf_e6": mkt.settled_pyth_conf_e6,
                    "settled_pyth_slot": mkt.settled_pyth_slot,
                    "unresolved_losing_oi_e6": mkt.unresolved_losing_oi_e6,
                    "settlement_bounty_e6": mkt.settlement_bounty_e6,
                    "status": mkt.status,
                    "bump": mkt.bump,
                }
            },
            "SpotPosition": {
                "tag": "PPMSPT02",
                "len": spt_bytes.len(),
                "hex": hex_encode(&spt_bytes),
                "fields": {
                    "market_hex": hex_encode(&market_pk),
                    "owner_hex": hex_encode(&owner),
                    "yes_shares_e6": spt.yes_shares_e6,
                    "no_shares_e6": spt.no_shares_e6,
                    "lp_shares": spt.lp_shares,
                    "sheltered_debt_e6": spt.sheltered_debt_e6,
                    "bump": spt.bump,
                }
            },
            "PerpPosition": {
                "tag": "PPMPRP02",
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
                    "realized_pnl_e6": prp.realized_pnl_e6,
                    "partial_liq_count": prp.partial_liq_count,
                    "adl_count": prp.adl_count,
                    "bump": prp.bump,
                }
            },
        },
        "instructions": ix_json,
        "events": {
            "magic": "PPMEVT02",
            "SwapEvent": { "kind": EVENT_KIND_SWAP, "len": ev_swap_bytes.len(), "hex": hex_encode(&ev_swap_bytes) },
            "PerpEvent": { "kind": EVENT_KIND_PERP, "len": ev_perp_bytes.len(), "hex": hex_encode(&ev_perp_bytes) },
            "ResolveEvent": { "kind": EVENT_KIND_RESOLVE, "len": ev_resolve_bytes.len(), "hex": hex_encode(&ev_resolve_bytes) },
        },
        "pyth_fixtures": {
            "program_id": PYTH_RECEIVER_PROGRAM_ID.to_string(),
            "SOL_USD": { "feed_id_hex": hex_encode(&SOL_FEED_ID), "len": pyth_sol_bytes.len(), "expected_price_e6": 168_425_000u64, "expected_conf_e6": 420_000u64, "hex": hex_encode(&pyth_sol_bytes) },
            "BTC_USD": { "feed_id_hex": hex_encode(&BTC_FEED_ID), "len": pyth_btc_bytes.len(), "expected_price_e6": 105_432_120_000u64, "expected_conf_e6": 150_000_000u64, "hex": hex_encode(&pyth_btc_bytes) },
            "ETH_USD": { "feed_id_hex": hex_encode(&ETH_FEED_ID), "len": pyth_eth_bytes.len(), "expected_price_e6": 3_850_500_000u64, "expected_conf_e6": 2_500_000u64, "hex": hex_encode(&pyth_eth_bytes) },
        },
        "ewma_vectors": [
            { "dt": 0, "last_prob_e9": 700_000_000u64, "ewma_prev_e9": 500_000_000u64, "half_life": 60u32, "max_vel": 2_500_000u32, "expected_ewma_e9": ewma_dt0 },
            { "dt": 10, "last_prob_e9": 700_000_000u64, "ewma_prev_e9": 500_000_000u64, "half_life": 60u32, "max_vel": 2_500_000u32, "expected_ewma_e9": ewma_dt10 },
            { "dt": 60, "last_prob_e9": 600_000_000u64, "ewma_prev_e9": 500_000_000u64, "half_life": 60u32, "max_vel": 2_500_000u32, "expected_ewma_e9": ewma_dt60 },
        ],
        "partial_liquidation_vector": partial_vec,
    });

    let out_path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("test_vectors.json");
    fs::write(&out_path, serde_json::to_string_pretty(&vectors).unwrap()).unwrap();
    println!(
        "[TEST 22] Exported PulsePM v2 golden test vectors to {}",
        out_path.display()
    );
}


// ============================================================================
// PASS-2 ADVERSARIAL EXPLOIT REGRESSION SUITE (TESTS 23..32)
// ============================================================================

#[test]
fn test_23_p0_01_forgiven_funding_cash_theft_blocked() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 30 * 86_400;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(101);
    let attacker = bank.create_funded_wallet(102);
    let whale = bank.create_funded_wallet(103);
    let keeper = bank.create_funded_wallet(104);
    let trader_b = bank.create_funded_wallet(105);

    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (att_u, _) = UserAccount::pda(&pid, &attacker);
    let (w_u, _) = UserAccount::pda(&pid, &whale);
    let (b_u, _) = UserAccount::pda(&pid, &trader_b);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(attacker, 2);
    bank.faucet(whale, 3);
    bank.faucet(trader_b, 2);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        expiry_ts,
        10_000_000_000,
        500_000_000,
        [0u8; 32],
        60,
        2_500_000,
        0,
    );
    let (w_spot, _) = SpotPosition::pda(&pid, &mkt, &whale);
    let (att_perp, _) = PerpPosition::pda(&pid, &mkt, &attacker);
    let (b_perp, _) = PerpPosition::pda(&pid, &mkt, &trader_b);

    // Part A: OpenOrModifyPerp forgiven-funding theft blocked.
    // Attacker opens 5x Long ($100 coll -> $500 size at ~0.5005)
    bank.execute(
        &[
            (attacker, true, true),
            (config_pda, false, true),
            (att_u, false, true),
            (mkt, false, true),
            (att_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 100_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // Whale pumps spot to ~0.70 and EWMA catches up (raw_pnl ~= +$100)
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 6_000_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    bank.warp(1_200);
    bank.execute(
        &[(keeper, true, true), (mkt, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 180_000_000,
            oracle_fair_prob_e9: 700_000_000,
        },
    )
    .unwrap();

    // Set heavy accrued funding on market so attacker owes $150 (> $100 collateral; true equity ~= $50)
    let mut m_state = bank.get_market(0);
    m_state.cum_funding_e9 = 300_000_000; // Long funding_pnl = -500 * 0.30 = -$150
    bank.accounts.get_mut(&mkt).unwrap().data = borsh::to_vec(&m_state).unwrap();

    // Exploit attempt: add $1 at 1x hoping unpaid $50 funding gets forgiven into bad_debt_e6!
    assert_eq!(
        bank.execute(
            &[
                (attacker, true, true),
                (config_pda, false, true),
                (att_u, false, true),
                (mkt, false, true),
                (att_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_LONG_YES,
                collateral_e6: 1_000_000,
                leverage_bps: 10_000,
                limit_prob_e9: 0,
            },
        )
        .unwrap_err(),
        PulseError::InsufficientBalance.into()
    );
    assert_eq!(bank.get_config().bad_debt_e6, 0, "Zero bad debt forged!");

    // Legitimate top-up covering full $150 funding + $1 min collateral ($51 deposit) succeeds with 0 drift!
    let ins_before = bank.get_config().insurance_vault_usdc;
    bank.execute(
        &[
            (attacker, true, true),
            (config_pda, false, true),
            (att_u, false, true),
            (mkt, false, true),
            (att_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 51_000_000,
            leverage_bps: 10_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    assert_eq!(bank.get_config().bad_debt_e6, 0);
    assert_eq!(bank.get_perp(0, &attacker).collateral_e6, 1_000_000);
    assert_eq!(
        bank.get_config().total_locked_perp_collateral_e6,
        1_000_000
    );
    assert!(
        bank.get_config().insurance_vault_usdc >= ins_before + 150_000_000,
        "Full $150 unpaid funding transferred to insurance vault!"
    );

    // Part B: AdlDeleveragePerp must reject net-unprofitable positions BEFORE mutating state,
    // handle unpaid funding on net-profitable positions without phantom collateral,
    // and cap close_size <= old_skew when bad_debt == 0.
    // Close attacker first and create fresh scenario on trader_b.
    bank.execute(
        &[
            (attacker, true, true),
            (config_pda, false, true),
            (att_u, false, true),
            (mkt, false, true),
            (att_perp, false, true),
        ],
        &PulseInstruction::ClosePerp { min_payout_e6: 0 },
    )
    .unwrap();

    // Open Long $1,000 ($200 coll) for trader_b, set entry_prob=0.50, ewma=0.75 (raw_pnl=+$250)
    bank.execute(
        &[
            (trader_b, true, true),
            (config_pda, false, true),
            (b_u, false, true),
            (mkt, false, true),
            (b_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let mut b_pos = bank.get_perp(0, &trader_b);
    b_pos.entry_prob_e9 = 500_000_000;
    b_pos.entry_cum_funding_e9 = 0;
    bank.accounts.get_mut(&b_perp).unwrap().data = borsh::to_vec(&b_pos).unwrap();

    let mut m_adl = bank.get_market(0);
    m_adl.ewma_mark_prob_e9 = 750_000_000;
    m_adl.last_prob_e9 = 750_000_000;
    m_adl.last_mark_ts = bank.now_ts;
    m_adl.last_funding_ts = bank.now_ts;
    // Case B1: funding_pnl = -$300, raw_pnl = +$250 => net_pnl = -$50 <= 0 -> REJECTED!
    m_adl.cum_funding_e9 = 300_000_000;
    bank.accounts.get_mut(&mkt).unwrap().data = borsh::to_vec(&m_adl).unwrap();

    let mut cfg_adl = bank.get_config();
    cfg_adl.bad_debt_e6 = 50_000_000;
    bank.accounts.get_mut(&config_pda).unwrap().data = borsh::to_vec(&cfg_adl).unwrap();

    assert_eq!(
        bank.execute(
            &[
                (keeper, true, true),
                (config_pda, false, true),
                (mkt, false, true),
                (b_perp, false, true),
                (b_u, false, true),
            ],
            &PulseInstruction::AdlDeleveragePerp,
        )
        .unwrap_err(),
        PulseError::PositionNotAdlEligible.into()
    );
    assert_eq!(bank.get_config().bad_debt_e6, 50_000_000);

    // Case B2: funding_pnl = -$220 (> $200 coll, unpaid = $20), raw_pnl = +$250 => net_pnl = +$30 > 0!
    // Must force full close, deduct $20 unpaid from $250 raw_pnl -> $230 net_chunk_profit,
    // cure $50 bad_debt -> $180 paid to trader_b, exact 0-drift conservation!
    m_adl.cum_funding_e9 = 220_000_000;
    bank.accounts.get_mut(&mkt).unwrap().data = borsh::to_vec(&m_adl).unwrap();
    let total_sys_before = bank.get_config().insurance_vault_usdc
        + bank.get_config().total_locked_perp_collateral_e6
        + bank.get_user(&trader_b).usdc_balance;
    let b_bal_pre = bank.get_user(&trader_b).usdc_balance;

    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (mkt, false, true),
            (b_perp, false, true),
            (b_u, false, true),
        ],
        &PulseInstruction::AdlDeleveragePerp,
    )
    .unwrap();
    let total_sys_after = bank.get_config().insurance_vault_usdc
        + bank.get_config().total_locked_perp_collateral_e6
        + bank.get_user(&trader_b).usdc_balance;
    assert_eq!(total_sys_after, total_sys_before, "Exact 0-drift ADL conservation!");
    assert_eq!(bank.get_perp(0, &trader_b).is_open, 0, "Forced full close!");
    assert_eq!(bank.get_config().bad_debt_e6, 0);
    assert_eq!(bank.get_user(&trader_b).usdc_balance - b_bal_pre, 180_000_000);

    // Case B3: bad_debt_e6 == 0, ADL active via low insurance -> close_size MUST cap <= old_skew!
    bank.execute(
        &[
            (trader_b, true, true),
            (config_pda, false, true),
            (b_u, false, true),
            (mkt, false, true),
            (b_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 500_000_000,
            leverage_bps: 20_000, // $1,000 Long
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    bank.execute(
        &[
            (attacker, true, true),
            (config_pda, false, true),
            (att_u, false, true),
            (mkt, false, true),
            (att_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 400_000_000,
            leverage_bps: 20_000, // $800 Short -> old_skew = $200 Long
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let mut b_pos2 = bank.get_perp(0, &trader_b);
    b_pos2.entry_prob_e9 = 500_000_000;
    bank.accounts.get_mut(&b_perp).unwrap().data = borsh::to_vec(&b_pos2).unwrap();
    let mut cfg_low = bank.get_config();
    cfg_low.insurance_vault_usdc = 10_000_000_000; // < $20k adl_threshold, bad_debt == 0
    bank.accounts.get_mut(&config_pda).unwrap().data = borsh::to_vec(&cfg_low).unwrap();

    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (mkt, false, true),
            (b_perp, false, true),
            (b_u, false, true),
        ],
        &PulseInstruction::AdlDeleveragePerp,
    )
    .unwrap();
    assert_eq!(
        bank.get_perp(0, &trader_b).size_e6,
        800_000_000,
        "ADL must cap close_size at old_skew ($200) and never flip skew polarity!"
    );
    assert_eq!(bank.get_market(0).long_oi_e6, bank.get_market(0).short_oi_e6);
}

#[test]
fn test_24_p0_02_pause_adl_and_skew_flip_pingpong_blocked() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(110);
    let t1 = bank.create_funded_wallet(111);
    let t2 = bank.create_funded_wallet(112);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (t1_u, _) = UserAccount::pda(&pid, &t1);
    let (t2_u, _) = UserAccount::pda(&pid, &t2);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(t1, 2);
    bank.faucet(t2, 2);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 7 * 86_400,
        10_000_000_000,
        500_000_000,
        [0u8; 32],
        60,
        2_500_000,
        0,
    );
    let (t1_perp, _) = PerpPosition::pda(&pid, &mkt, &t1);
    let (t2_perp, _) = PerpPosition::pda(&pid, &mkt, &t2);

    // t1 opens $1,000 Long
    bank.execute(
        &[
            (t1, true, true),
            (config_pda, false, true),
            (t1_u, false, true),
            (mkt, false, true),
            (t1_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // Pause protocol -> BOTH skew-reducing Short ($500) AND skew-flipping Short ($1,900) MUST revert!
    bank.execute(
        &[(admin, true, true), (config_pda, false, true)],
        &PulseInstruction::SetProtocolPaused { paused: 1 },
    )
    .unwrap();
    for &(coll, lev) in &[(100_000_000u64, 50_000u32), (380_000_000u64, 50_000u32)] {
        assert_eq!(
            bank.execute(
                &[
                    (t2, true, true),
                    (config_pda, false, true),
                    (t2_u, false, true),
                    (mkt, false, true),
                    (t2_perp, false, true),
                    (system_program::ID, false, false),
                ],
                &PulseInstruction::OpenOrModifyPerp {
                    direction: DIR_SHORT_YES,
                    collateral_e6: coll,
                    leverage_bps: lev,
                    limit_prob_e9: 0,
                },
            )
            .unwrap_err(),
            PulseError::ProtocolPaused.into()
        );
    }

    // Unpause and activate ADL (bad_debt_e6 > 0):
    bank.execute(
        &[(admin, true, true), (config_pda, false, true)],
        &PulseInstruction::SetProtocolPaused { paused: 0 },
    )
    .unwrap();
    let mut cfg = bank.get_config();
    cfg.bad_debt_e6 = 10_000_000;
    bank.accounts.get_mut(&config_pda).unwrap().data = borsh::to_vec(&cfg).unwrap();

    // Polarity-flipping Short $1,500 (+1000 -> -500, new_skew 500 < old_skew 1000) MUST fail with AdlModeActive!
    assert_eq!(
        bank.execute(
            &[
                (t2, true, true),
                (config_pda, false, true),
                (t2_u, false, true),
                (mkt, false, true),
                (t2_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_SHORT_YES,
                collateral_e6: 300_000_000,
                leverage_bps: 50_000, // $1,500 flips polarity!
                limit_prob_e9: 0,
            },
        )
        .unwrap_err(),
        PulseError::AdlModeActive.into()
    );

    // Genuine non-flipping skew-reducing Short $500 (+1000 -> +500) succeeds with 50% fee discount!
    let t2_pre = bank.get_user(&t2).usdc_balance;
    bank.execute(
        &[
            (t2, true, true),
            (config_pda, false, true),
            (t2_u, false, true),
            (mkt, false, true),
            (t2_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 100_000_000,
            leverage_bps: 50_000, // $500
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    assert_eq!(t2_pre - bank.get_user(&t2).usdc_balance, 100_250_000); // 5 bps discounted fee

    // Clear ADL and test polarity-flipping Short $900 (+500 -> -400): MUST pay FULL 10 bps fee (no discount)!
    let mut cfg2 = bank.get_config();
    cfg2.bad_debt_e6 = 0;
    bank.accounts.get_mut(&config_pda).unwrap().data = borsh::to_vec(&cfg2).unwrap();
    let t2_pre2 = bank.get_user(&t2).usdc_balance;
    bank.execute(
        &[
            (t2, true, true),
            (config_pda, false, true),
            (t2_u, false, true),
            (mkt, false, true),
            (t2_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 180_000_000,
            leverage_bps: 50_000, // $900 flips +500 -> -400
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    assert_eq!(
        t2_pre2 - bank.get_user(&t2).usdc_balance,
        180_900_000,
        "Polarity-flipping trade must pay full 10 bps fee ($0.90), never 50% discount!"
    );
}

#[test]
fn test_25_p0_03_add_liquidity_1_micro_usdc_split_floor_theft_zero_profit() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(120);
    let attacker = bank.create_funded_wallet(121);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (att_u, _) = UserAccount::pda(&pid, &attacker);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 5);
    bank.faucet(attacker, 1);

    // Test both P=0.60 and P=0.99 markets where split-floor theft previously yielded +59.99% / +98.99% ROI!
    for (mid, init_p) in [(0u64, 600_000_000u64), (1u64, 990_000_000u64)] {
        let mkt = bank.create_market(
            admin,
            mid,
            165_000_000,
            start_ts + 7 * 86_400,
            10_000_000_000,
            init_p,
            [0u8; 32],
            60,
            2_500_000,
            0,
        );
        let (att_spot, _) = SpotPosition::pda(&pid, &mkt, &attacker);

        if init_p == 990_000_000 {
            // At P=0.99, y0 ~= 2.33*L0 => 1 uUSDC gives add_l_active == 0 and is rejected fail-closed!
            assert_eq!(
                bank.execute(
                    &[
                        (attacker, true, true),
                        (config_pda, false, false),
                        (att_u, false, true),
                        (mkt, false, true),
                        (att_spot, false, true),
                        (system_program::ID, false, false),
                    ],
                    &PulseInstruction::AddLiquidity {
                        usdc_amount_e6: 1,
                        min_lp_shares: 1,
                    },
                )
                .unwrap_err(),
                PulseError::SlippageExceeded.into()
            );
        }

        let dust_dep = if init_p == 990_000_000 { 3u64 } else { 1u64 };
        for _ in 0..10 {
            bank.execute(
                &[
                    (attacker, true, true),
                    (config_pda, false, false),
                    (att_u, false, true),
                    (mkt, false, true),
                    (att_spot, false, true),
                    (system_program::ID, false, false),
                ],
                &PulseInstruction::AddLiquidity {
                    usdc_amount_e6: dust_dep,
                    min_lp_shares: 1,
                },
            )
            .unwrap();
        }
        let s = bank.get_spot(mid, &attacker);
        let m = bank.get_market(mid);
        assert_eq!(s.yes_shares_e6, 0, "Zero stolen YES shares at P={}", init_p);
        assert_eq!(s.no_shares_e6, 0, "Zero stolen NO shares at P={}", init_p);
        let f_q = pulse_pm::pm_amm_math::invariant_f_q40(m.x_yes_e6, m.y_no_e6, m.l_active_e6)
            .unwrap();
        assert!(f_q <= 0, "Curve invariant F <= 0 must hold after 1-uUSDC AddLiquidity!");
        assert_eq!(
            m.vault_usdc_e6,
            m.sheltered_usdc_e6 + m.x_yes_e6 + m.sheltered_yes_e6
        );
        assert_eq!(
            m.vault_usdc_e6,
            m.sheltered_usdc_e6 + m.y_no_e6 + m.sheltered_no_e6
        );
    }
}

#[test]
fn test_26_p0_04_unprivileged_create_market_and_u128_shift_overflow_blocked() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(130);
    let attacker = bank.create_funded_wallet(131);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (admin_u, _) = UserAccount::pda(&pid, &admin);
    let (att_u, _) = UserAccount::pda(&pid, &attacker);
    let (mkt0, _) = Market::pda(&pid, 0);
    let (att_spot, _) = SpotPosition::pda(&pid, &mkt0, &attacker);
    let (admin_spot, _) = SpotPosition::pda(&pid, &mkt0, &admin);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(attacker, 2);

    // 1. Non-admin CreateMarket rejected with Unauthorized
    assert_eq!(
        bank.execute(
            &[
                (attacker, true, true),
                (config_pda, false, true),
                (att_u, false, true),
                (mkt0, false, true),
                (att_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::CreateMarket {
                market_id: 0,
                symbol: pad_bytes("SPAM-1"),
                question: pad_bytes("Spam market"),
                asset_code: 0,
                strike_price_e6: 100_000_000,
                expiry_ts: start_ts + 86_400,
                min_tau_secs: 3600,
                initial_l0_e6: 10_000_000,
                initial_prob_e9: 500_000_000,
                pyth_feed_id: [0u8; 32],
                ewma_half_life_secs: 60,
                max_mark_vel_e9_per_sec: 2_500_000,
                settlement_bounty_e6: 0,
            },
        )
        .unwrap_err(),
        PulseError::Unauthorized.into()
    );

    // 2. Pyth market with strike_price_e6 == 0 rejected
    assert_eq!(
        bank.execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (admin_u, false, true),
                (mkt0, false, true),
                (admin_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::CreateMarket {
                market_id: 0,
                symbol: pad_bytes("BAD-STRIKE"),
                question: pad_bytes("Zero strike Pyth"),
                asset_code: 0,
                strike_price_e6: 0,
                expiry_ts: start_ts + 86_400,
                min_tau_secs: 3600,
                initial_l0_e6: 100_000_000,
                initial_prob_e9: 500_000_000,
                pyth_feed_id: SOL_FEED_ID,
                ewma_half_life_secs: 60,
                max_mark_vel_e9_per_sec: 2_500_000,
                settlement_bounty_e6: 0,
            },
        )
        .unwrap_err(),
        PulseError::InvalidParameter.into()
    );

    // 3. ewma_half_life_secs < 10 rejected
    assert_eq!(
        bank.execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (admin_u, false, true),
                (mkt0, false, true),
                (admin_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::CreateMarket {
                market_id: 0,
                symbol: pad_bytes("FAST-EWMA"),
                question: pad_bytes("Too fast half life"),
                asset_code: 0,
                strike_price_e6: 100_000_000,
                expiry_ts: start_ts + 86_400,
                min_tau_secs: 3600,
                initial_l0_e6: 100_000_000,
                initial_prob_e9: 500_000_000,
                pyth_feed_id: [0u8; 32],
                ewma_half_life_secs: 1,
                max_mark_vel_e9_per_sec: 2_500_000,
                settlement_bounty_e6: 0,
            },
        )
        .unwrap_err(),
        PulseError::InvalidParameter.into()
    );

    // 4. Duration > 365 days rejected
    assert_eq!(
        bank.execute(
            &[
                (admin, true, true),
                (config_pda, false, true),
                (admin_u, false, true),
                (mkt0, false, true),
                (admin_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::CreateMarket {
                market_id: 0,
                symbol: pad_bytes("LONG-DUR"),
                question: pad_bytes("Too long duration"),
                asset_code: 0,
                strike_price_e6: 100_000_000,
                expiry_ts: start_ts + 400 * 86_400,
                min_tau_secs: 3600,
                initial_l0_e6: 100_000_000,
                initial_prob_e9: 500_000_000,
                pyth_feed_id: [0u8; 32],
                ewma_half_life_secs: 60,
                max_mark_vel_e9_per_sec: 2_500_000,
                settlement_bounty_e6: 0,
            },
        )
        .unwrap_err(),
        PulseError::InvalidParameter.into()
    );

    // 5. Direct u128 << 80 overflow safety in compute_dynamic_l_target for rem >= 2^48 and i64::MAX
    let l_huge1 = compute_dynamic_l_target(10_000_000_000, 0, i64::MAX, 60, 0).unwrap();
    assert_eq!(l_huge1, 10_000_000_000);
    let l_huge2 = compute_dynamic_l_target(10_000_000_000, 0, 1i64 << 52, 60, 1i64 << 50).unwrap();
    assert!(l_huge2 > 8_000_000_000 && l_huge2 < 9_000_000_000);
}

#[test]
fn test_27_p0_05_remove_liquidity_blocked_beneath_open_perp_oi() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(140);
    let trader = bank.create_funded_wallet(141);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (admin_u, _) = UserAccount::pda(&pid, &admin);
    let (t_u, _) = UserAccount::pda(&pid, &trader);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(trader, 2);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 7 * 86_400,
        10_000_000_000, // $10,000 L0
        500_000_000,
        [0u8; 32],
        60,
        2_500_000,
        0,
    );
    let (admin_spot, _) = SpotPosition::pda(&pid, &mkt, &admin);
    let (t_perp, _) = PerpPosition::pda(&pid, &mkt, &trader);

    // Trader opens $10,000 Long ($2,000 @ 5x) => min required L_active = max(10k/4, 10k/2) = $5,000!
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 2_000_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // Admin tries to burn 60% of LP shares (would drop L_active to $4,000 < $5,000) -> REJECTED!
    let lp_total = bank.get_spot(0, &admin).lp_shares;
    assert_eq!(
        bank.execute(
            &[
                (admin, true, true),
                (config_pda, false, false),
                (admin_u, false, true),
                (mkt, false, true),
                (admin_spot, false, true),
            ],
            &PulseInstruction::RemoveLiquidity {
                lp_shares_burn: (lp_total * 60) / 100,
                min_usdc_out_e6: 1,
            },
        )
        .unwrap_err(),
        PulseError::InsufficientLiquidity.into()
    );

    // Burning 20% leaves L_active ~$8,000 >= $5,000 -> SUCCEEDS and preserves F <= 0!
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, false),
            (admin_u, false, true),
            (mkt, false, true),
            (admin_spot, false, true),
        ],
        &PulseInstruction::RemoveLiquidity {
            lp_shares_burn: (lp_total * 20) / 100,
            min_usdc_out_e6: 1,
        },
    )
    .unwrap();
    let m = bank.get_market(0);
    assert!(m.l_active_e6 >= 5_000_000_000);
    assert!(
        pulse_pm::pm_amm_math::invariant_f_q40(m.x_yes_e6, m.y_no_e6, m.l_active_e6).unwrap() <= 0
    );
}

#[test]
fn test_28_p0_06_ewma_1s_crank_spam_subdivision_invariance_no_freeze() {
    // Part A: Pure math time-subdivision invariance
    let (single_60, _) =
        compute_ewma_mark_prob(700_000_000, 500_000_000, 1000, 5000, 1060, 60, 2_500_000).unwrap();
    let mut stepped = 500_000_000u64;
    let mut ts = 1000i64;
    for _ in 0..60 {
        let (next, next_ts) =
            compute_ewma_mark_prob(700_000_000, stepped, ts, 5000, ts + 1, 60, 2_500_000).unwrap();
        stepped = next;
        ts = next_ts;
    }
    assert!(
        single_60.abs_diff(600_000_000) <= 5,
        "Single 60s half-life must reach ~0.60, got {}",
        single_60
    );
    assert!(
        stepped.abs_diff(single_60) <= 200,
        "60x 1s crank spam must match single 60s jump! stepped={} vs single={}",
        stepped,
        single_60
    );

    // Velocity-saturated regime: obs=0.90, max_vel=0.25%/s => 60x 1s advances full +15% to 0.65!
    let mut sat = 500_000_000u64;
    for i in 0..60 {
        let (next, _) =
            compute_ewma_mark_prob(900_000_000, sat, 1000 + i, 5000, 1001 + i, 60, 2_500_000)
                .unwrap();
        sat = next;
    }
    assert_eq!(sat, 650_000_000, "Velocity cap must saturate cleanly at +15%");

    // Same-slot flash-swap protection preserved strictly: dt == 0 => delta == 0
    let (dt0, _) =
        compute_ewma_mark_prob(950_000_000, 500_000_000, 1000, 5000, 1000, 60, 2_500_000).unwrap();
    assert_eq!(dt0, 500_000_000);

    // Part B: On-chain 1s crank spam cannot save an underwater 5x whale from liquidation!
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;
    let admin = bank.create_funded_wallet(145);
    let trader = bank.create_funded_wallet(146);
    let whale = bank.create_funded_wallet(147);
    let keeper = bank.create_funded_wallet(148);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (t_u, _) = UserAccount::pda(&pid, &trader);
    let (w_u, _) = UserAccount::pda(&pid, &whale);
    let (k_u, _) = UserAccount::pda(&pid, &keeper);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);
    bank.faucet(trader, 1);
    bank.faucet(whale, 3);
    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        start_ts + 7 * 86_400,
        10_000_000_000,
        500_000_000,
        [0u8; 32],
        60,
        2_500_000,
        0,
    );
    let (t_perp, _) = PerpPosition::pda(&pid, &mkt, &trader);
    let (w_spot, _) = SpotPosition::pda(&pid, &mkt, &whale);

    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_NO,
            amount_in_e6: 6_000_000_000,
            min_amount_out_e6: 1,
        },
    )
    .unwrap();

    // Spam 90 consecutive 1-second cranks!
    for _ in 0..90 {
        bank.warp(1);
        bank.execute(
            &[(keeper, true, true), (mkt, false, true)],
            &PulseInstruction::CrankFundingAndOracle {
                oracle_spot_e6: 0,
                oracle_fair_prob_e9: 0,
            },
        )
        .unwrap();
    }
    assert!(
        bank.get_market(0).ewma_mark_prob_e9 < 370_000_000,
        "EWMA must track crash despite 1s crank spam!"
    );
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::LiquidatePerp,
    )
    .unwrap();
}

#[test]
fn test_29_p0_07_resolved_market_loser_sweep_zero_global_oi_inflation() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 7200;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(150);
    let long_w = bank.create_funded_wallet(151);
    let short_w = bank.create_funded_wallet(152);
    let keeper = bank.create_funded_wallet(153);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (l_u, _) = UserAccount::pda(&pid, &long_w);
    let (s_u, _) = UserAccount::pda(&pid, &short_w);
    let (k_u, _) = UserAccount::pda(&pid, &keeper);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 4);
    bank.faucet(long_w, 3);
    bank.faucet(short_w, 3);

    // Market 0 (Pyth): balanced $10k Long vs $10k Short => global_net_perp_oi == 0
    let mkt0 = bank.create_market(
        admin,
        0,
        165_000_000,
        expiry_ts,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );
    let (l_p0, _) = PerpPosition::pda(&pid, &mkt0, &long_w);
    let (s_p0, _) = PerpPosition::pda(&pid, &mkt0, &short_w);

    bank.execute(
        &[
            (long_w, true, true),
            (config_pda, false, true),
            (l_u, false, true),
            (mkt0, false, true),
            (l_p0, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 2_000_000_000,
            leverage_bps: 50_000, // $10k Long
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    bank.execute(
        &[
            (short_w, true, true),
            (config_pda, false, true),
            (s_u, false, true),
            (mkt0, false, true),
            (s_p0, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_SHORT_YES,
            collateral_e6: 2_000_000_000,
            leverage_bps: 50_000, // $10k Short
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    assert_eq!(bank.get_config().global_net_perp_oi_e6, 0);

    // Market 1 (Manual): skewed $5k Long vs $0 Short => global_net_perp_oi == $5k
    let mkt1 = bank.create_market(
        admin,
        1,
        165_000_000,
        expiry_ts,
        10_000_000_000,
        500_000_000,
        [0u8; 32],
        60,
        2_500_000,
        0,
    );
    let (l_p1, _) = PerpPosition::pda(&pid, &mkt1, &long_w);
    bank.execute(
        &[
            (long_w, true, true),
            (config_pda, false, true),
            (l_u, false, true),
            (mkt1, false, true),
            (l_p1, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 1_000_000_000,
            leverage_bps: 50_000, // $5k Long
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    assert_eq!(bank.get_config().global_net_perp_oi_e6, 5_000_000_000);

    // Resolve Market 1 via ResolveMarket -> active skew ($5k) retired IMMEDIATELY!
    bank.now_ts = expiry_ts + 15;
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (mkt1, false, true),
        ],
        &PulseInstruction::ResolveMarket {
            outcome: STATUS_RESOLVED_YES,
            settled_spot_e6: 170_000_000,
        },
    )
    .unwrap();
    assert_eq!(
        bank.get_config().global_net_perp_oi_e6,
        0,
        "Resolved market skew must retire immediately upon resolution!"
    );

    // Resolve Market 0 YES via ResolveMarketPyth (writable config_pda) & sweep losing Short:
    let pyth_acc = Pubkey::new_from_array([0xB1; 32]);
    bank.put_account(
        pyth_acc,
        PYTH_RECEIVER_PROGRAM_ID,
        build_pyth_price_update_v2(
            SOL_FEED_ID,
            VERIFICATION_LEVEL_FULL,
            175_00000000,
            10_000000,
            -8,
            expiry_ts + 5,
            expiry_ts - 5,
            310_001_000,
        ),
    );
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt0, false, true),
            (pyth_acc, false, false),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::ResolveMarketPyth,
    )
    .unwrap();
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt0, false, true),
            (s_p0, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::LiquidatePerp,
    )
    .unwrap();
    assert_eq!(
        bank.get_config().global_net_perp_oi_e6,
        0,
        "Sweeping resolved losing short must NEVER inflate global_net_perp_oi_e6!"
    );
}

#[test]
fn test_30_p0_08_left_tail_p001_buy_yes_right_tail_p999_buy_no_and_100m_pool_invariant() {
    let l_std: u64 = 10_000_000_000; // $10,000

    // 1. Left-tail Buy YES across P in [0.0010, 0.0030] (previously 100% DoS!)
    for &p_e9 in &[1_000_000u64, 1_500_000, 2_000_000, 3_000_000] {
        let z = inv_cdf_e9(p_e9).unwrap();
        let (x, y) = reserves_from_z_l(z, l_std).unwrap();
        let f_pre = pulse_pm::pm_amm_math::invariant_f_q40(x, y, l_std).unwrap();
        assert!(f_pre <= 0);
        for &amt in &[1_000_000u64, 100_000_000] {
            let q = quote_buy_yes(x, y, l_std, amt).unwrap();
            assert!(q.amount_out_e6 > amt, "Left-tail Buy YES must yield > 1x shares");
            let f_post =
                pulse_pm::pm_amm_math::invariant_f_q40(q.x_new_e6, q.y_new_e6, l_std).unwrap();
            assert!(f_post <= f_pre, "F_post <= F_pre violated at P={}", p_e9);
            let qs = quote_sell_yes(q.x_new_e6, q.y_new_e6, l_std, q.amount_out_e6).unwrap();
            assert!(qs.amount_out_e6 <= amt, "Zero round-trip profit at left tail!");
        }
    }

    // 2. Right-tail Buy NO across P in [0.9970, 0.9990]
    for &p_e9 in &[997_000_000u64, 998_000_000, 998_500_000, 999_000_000] {
        let z = inv_cdf_e9(p_e9).unwrap();
        let (x, y) = reserves_from_z_l(z, l_std).unwrap();
        let f_pre = pulse_pm::pm_amm_math::invariant_f_q40(x, y, l_std).unwrap();
        assert!(f_pre <= 0);
        for &amt in &[1_000_000u64, 100_000_000] {
            let q = quote_buy_no(x, y, l_std, amt).unwrap();
            assert!(q.amount_out_e6 > amt, "Right-tail Buy NO must yield > 1x shares");
            let f_post =
                pulse_pm::pm_amm_math::invariant_f_q40(q.x_new_e6, q.y_new_e6, l_std).unwrap();
            assert!(f_post <= f_pre, "F_post <= F_pre violated at P={}", p_e9);
            let qs = quote_sell_no(q.x_new_e6, q.y_new_e6, l_std, q.amount_out_e6).unwrap();
            assert!(qs.amount_out_e6 <= amt, "Zero round-trip profit at right tail!");
        }
    }

    // 3. $100M pool (L = 1e14) across extreme & interior probabilities: strict F <= 0 guarantee!
    let l_100m: u64 = 100_000_000_000_000;
    for &p_e9 in &[
        1_000_000u64,
        10_000_000,
        100_000_000,
        500_000_000,
        900_000_000,
        990_000_000,
        999_000_000,
    ] {
        let z = inv_cdf_e9(p_e9).unwrap();
        let (x, y) = reserves_from_z_l(z, l_100m).unwrap();
        let f0 = pulse_pm::pm_amm_math::invariant_f_q40(x, y, l_100m).unwrap();
        assert!(f0 <= 0, "$100M reserves_from_z_l must enforce F <= 0 at P={}", p_e9);
        if p_e9 < 999_000_000 {
            let qy = quote_buy_yes(x, y, l_100m, 50_000_000_000).unwrap();
            let fy = pulse_pm::pm_amm_math::invariant_f_q40(qy.x_new_e6, qy.y_new_e6, l_100m)
                .unwrap();
            assert!(fy <= f0, "$100M Buy YES must preserve F <= f_target at P={}", p_e9);
        }
        if p_e9 > 1_000_000 {
            let qn = quote_buy_no(x, y, l_100m, 50_000_000_000).unwrap();
            let fn_q = pulse_pm::pm_amm_math::invariant_f_q40(qn.x_new_e6, qn.y_new_e6, l_100m)
                .unwrap();
            assert!(fn_q <= f0, "$100M Buy NO must preserve F <= f_target at P={}", p_e9);
        }
    }

    // 4. Positive-residual (f_pre > 0) fallback bracket convergence
    let (x0, y0) = reserves_from_z_l(0, l_std).unwrap();
    let q_fb_y = quote_buy_yes(x0 - 50, y0 - 50, l_std, 10_000_000).unwrap();
    assert!(
        pulse_pm::pm_amm_math::invariant_f_q40(q_fb_y.x_new_e6, q_fb_y.y_new_e6, l_std).unwrap()
            <= 0
    );
    let q_fb_n = quote_buy_no(x0 - 50, y0 - 50, l_std, 10_000_000).unwrap();
    assert!(
        pulse_pm::pm_amm_math::invariant_f_q40(q_fb_n.x_new_e6, q_fb_n.y_new_e6, l_std).unwrap()
            <= 0
    );
}

#[test]
fn test_31_p0_10_pyth_historical_vaa_cherry_picking_rejected_tier1_unique_crossing() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 3600;

    // Part A: Pure window checks
    // Tier-1 (now = expiry + 300): cherry-picked non-crossing updates MUST be rejected!
    assert_eq!(
        validate_settlement_window(expiry_ts + 20, expiry_ts + 10, expiry_ts, expiry_ts + 300)
            .unwrap_err(),
        PulseError::InvalidSettlementWindow.into()
    );
    assert_eq!(
        validate_settlement_window(expiry_ts + 1, expiry_ts, expiry_ts, expiry_ts + 300)
            .unwrap_err(),
        PulseError::InvalidSettlementWindow.into()
    );
    // Tier-1 unique crossing ACCEPTED
    validate_settlement_window(expiry_ts + 5, expiry_ts - 1, expiry_ts, expiry_ts + 300).unwrap();
    // Tier-2 (now = expiry + 1000): unique crossing STILL accepted, >30s non-crossing REJECTED, <=30s live ACCEPTED
    validate_settlement_window(expiry_ts + 2, expiry_ts - 1, expiry_ts, expiry_ts + 1000).unwrap();
    assert_eq!(
        validate_settlement_window(expiry_ts + 969, expiry_ts + 960, expiry_ts, expiry_ts + 1000)
            .unwrap_err(),
        PulseError::OraclePriceStale.into()
    );
    validate_settlement_window(expiry_ts + 985, expiry_ts + 980, expiry_ts, expiry_ts + 1000)
        .unwrap();

    // Part B: On-chain ResolveMarketPyth + CrankFundingAndOracle canonical shard-0 guard
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;
    let admin = bank.create_funded_wallet(160);
    let keeper = bank.create_funded_wallet(161);
    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (k_u, _) = UserAccount::pda(&pid, &keeper);
    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 2);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        expiry_ts,
        10_000_000_000,
        500_000_000,
        SOL_FEED_ID,
        60,
        2_500_000,
        0,
    );

    // Non-canonical Pyth PDA passed to CrankFundingAndOracle must NOT overwrite oracle_spot_e6!
    bank.warp(60);
    let random_pyth = Pubkey::new_from_array([0xC1; 32]);
    bank.put_account(
        random_pyth,
        PYTH_RECEIVER_PROGRAM_ID,
        build_pyth_price_update_v2(
            SOL_FEED_ID,
            VERIFICATION_LEVEL_FULL,
            999_00000000,
            10_000000,
            -8,
            bank.now_ts - 2,
            bank.now_ts - 10,
            10,
        ),
    );
    bank.execute(
        &[
            (keeper, true, true),
            (mkt, false, true),
            (random_pyth, false, false),
        ],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 888_000_000,
            oracle_fair_prob_e9: 999_000_000,
        },
    )
    .unwrap();
    assert_eq!(
        bank.get_market(0).oracle_spot_e6,
        165_000_000,
        "Spoofed Pyth PDA & fallback must not overwrite Pyth market telemetry!"
    );
    assert_eq!(bank.get_market(0).oracle_fair_prob_e9, 500_000_000);

    // Canonical shard-0 Push PDA with strictly monotonic publish_time updates telemetry cleanly!
    let canonical_pda = pulse_pm::pyth_oracle::derive_pyth_push_shard0_pda(&SOL_FEED_ID);
    bank.put_account(
        canonical_pda,
        PYTH_RECEIVER_PROGRAM_ID,
        build_pyth_price_update_v2(
            SOL_FEED_ID,
            VERIFICATION_LEVEL_FULL,
            171_25000000,
            10_000000,
            -8,
            bank.now_ts - 1,
            bank.now_ts - 5,
            11,
        ),
    );
    bank.execute(
        &[
            (keeper, true, true),
            (mkt, false, true),
            (canonical_pda, false, false),
        ],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 0,
            oracle_fair_prob_e9: 0, // 0 must preserve existing oracle_fair_prob_e9!
        },
    )
    .unwrap();
    assert_eq!(bank.get_market(0).oracle_spot_e6, 171_250_000);
    assert_eq!(bank.get_market(0).oracle_fair_prob_e9, 500_000_000);

    // At expiry + 120s: cherry-picked VAA rejected, unique expiry-crossing VAA accepted!
    bank.now_ts = expiry_ts + 120;
    let cherry_pyth = Pubkey::new_from_array([0xC2; 32]);
    bank.put_account(
        cherry_pyth,
        PYTH_RECEIVER_PROGRAM_ID,
        build_pyth_price_update_v2(
            SOL_FEED_ID,
            VERIFICATION_LEVEL_FULL,
            150_00000000,
            10_000000,
            -8,
            expiry_ts + 100,
            expiry_ts + 90, // NOT crossing expiry_ts!
            12,
        ),
    );
    assert_eq!(
        bank.execute(
            &[
                (keeper, true, true),
                (config_pda, false, true),
                (k_u, false, true),
                (mkt, false, true),
                (cherry_pyth, false, false),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::ResolveMarketPyth,
        )
        .unwrap_err(),
        PulseError::InvalidSettlementWindow.into()
    );

    let crossing_pyth = Pubkey::new_from_array([0xC3; 32]);
    bank.put_account(
        crossing_pyth,
        PYTH_RECEIVER_PROGRAM_ID,
        build_pyth_price_update_v2(
            SOL_FEED_ID,
            VERIFICATION_LEVEL_FULL,
            170_00000000,
            10_000000,
            -8,
            expiry_ts + 2,
            expiry_ts - 3, // Cryptographically unique expiry crossing!
            13,
        ),
    );
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (crossing_pyth, false, false),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::ResolveMarketPyth,
    )
    .unwrap();
    assert_eq!(bank.get_market(0).status, STATUS_RESOLVED_YES);
}

#[test]
fn test_32_p1_dust_sell_zero_output_resolved_funding_winner_and_adl_deadlock_recovery() {
    let _guard = RUNTIME_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let start_ts: i64 = 1_796_400_000;
    let expiry_ts: i64 = start_ts + 7 * 86_400;
    let mut bank = TestBank::new(start_ts);
    let pid = bank.program_id;

    let admin = bank.create_funded_wallet(170);
    let trader = bank.create_funded_wallet(171);
    let short_fund_a = bank.create_funded_wallet(172);
    let short_fund_b = bank.create_funded_wallet(173);
    let whale = bank.create_funded_wallet(174);
    let keeper = bank.create_funded_wallet(175);

    let (config_pda, _) = ProtocolConfig::pda(&pid);
    let (t_u, _) = UserAccount::pda(&pid, &trader);
    let (sa_u, _) = UserAccount::pda(&pid, &short_fund_a);
    let (sb_u, _) = UserAccount::pda(&pid, &short_fund_b);
    let (w_u, _) = UserAccount::pda(&pid, &whale);
    let (k_u, _) = UserAccount::pda(&pid, &keeper);

    bank.init_default_config(admin, 20_000_000_000);
    bank.faucet(admin, 4);
    bank.faucet(trader, 2);
    bank.faucet(short_fund_a, 1);
    bank.faucet(short_fund_b, 1);
    bank.faucet(whale, 3);

    let mkt = bank.create_market(
        admin,
        0,
        165_000_000,
        expiry_ts,
        10_000_000_000,
        500_000_000,
        [0u8; 32],
        60,
        2_500_000,
        0,
    );
    let (t_spot, _) = SpotPosition::pda(&pid, &mkt, &trader);
    let (w_spot, _) = SpotPosition::pda(&pid, &mkt, &whale);
    let (t_perp, _) = PerpPosition::pda(&pid, &mkt, &trader);
    let (sa_spot, _) = SpotPosition::pda(&pid, &mkt, &short_fund_a);
    let (sa_perp, _) = PerpPosition::pda(&pid, &mkt, &short_fund_a);
    let (sb_spot, _) = SpotPosition::pda(&pid, &mkt, &short_fund_b);
    let (sb_perp, _) = PerpPosition::pda(&pid, &mkt, &short_fund_b);

    // 1. P1-07: 1s crank spam (< 25 bps decay) leaves L_active, x, y unchanged (hysteresis)
    let m_pre_hyst = bank.get_market(0);
    bank.warp(1);
    bank.execute(
        &[(keeper, true, true), (mkt, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 0,
            oracle_fair_prob_e9: 0,
        },
    )
    .unwrap();
    let m_post_hyst = bank.get_market(0);
    assert_eq!(m_post_hyst.l_active_e6, m_pre_hyst.l_active_e6);
    assert_eq!(m_post_hyst.x_yes_e6, m_pre_hyst.x_yes_e6);
    assert_eq!(m_post_hyst.y_no_e6, m_pre_hyst.y_no_e6);

    // 2. P1-04: Dust sell yielding gross_usdc == 1, total_fee == 1, net_usdc == 0 -> ZeroOutput!
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, false),
            (t_u, false, true),
            (mkt, false, true),
            (t_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::MintMergeCompleteSet {
            is_mint: 1,
            amount_e6: 100,
        },
    )
    .unwrap();
    assert_eq!(
        bank.execute(
            &[
                (trader, true, true),
                (config_pda, false, true),
                (t_u, false, true),
                (mkt, false, true),
                (t_spot, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::SwapSpot {
                is_buy: 0,
                outcome: OUTCOME_YES,
                amount_in_e6: 2, // ~1 micro-USDC gross -> 1 micro-USDC ceil fee -> 0 net_usdc!
                min_amount_out_e6: 0,
            },
        )
        .unwrap_err(),
        PulseError::ZeroOutput.into()
    );
    assert_eq!(bank.get_spot(0, &trader).yes_shares_e6, 100, "Zero shares confiscated!");

    // 3. P1-06: Fresh open with 8% < margin < 12% rejected; existing position rescue top-up succeeds!
    bank.execute(
        &[
            (whale, true, true),
            (config_pda, false, true),
            (w_u, false, true),
            (mkt, false, true),
            (w_spot, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::SwapSpot {
            is_buy: 1,
            outcome: OUTCOME_YES,
            amount_in_e6: 2_600_000_000, // pushes spot ~0.60 while ewma stays 0.50 (~10% dislocation)
            min_amount_out_e6: 1,
        },
    )
    .unwrap();
    // Fresh 5x Long at fill ~0.602 vs ewma 0.50 => margin ~9.8% (> 8% maint, < 12% target) -> REJECTED!
    assert_eq!(
        bank.execute(
            &[
                (trader, true, true),
                (config_pda, false, true),
                (t_u, false, true),
                (mkt, false, true),
                (t_perp, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_LONG_YES,
                collateral_e6: 200_000_000,
                leverage_bps: 50_000,
                limit_prob_e9: 0,
            },
        )
        .unwrap_err(),
        PulseError::InsufficientBalance.into()
    );
    // Let EWMA catch up, open 5x Long, then craft 9.5% margin & verify 1x rescue top-up succeeds!
    bank.warp(600);
    bank.execute(
        &[(keeper, true, true), (mkt, false, true)],
        &PulseInstruction::CrankFundingAndOracle {
            oracle_spot_e6: 0,
            oracle_fair_prob_e9: 0,
        },
    )
    .unwrap();
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 200_000_000,
            leverage_bps: 50_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();
    let mut tp = bank.get_perp(0, &trader);
    let ewma_now = bank.get_market(0).ewma_mark_prob_e9;
    tp.entry_prob_e9 = ewma_now + 105_000_000; // raw_pnl = -$105 -> equity = $95 (9.5% margin < 12%!)
    bank.accounts.get_mut(&t_perp).unwrap().data = borsh::to_vec(&tp).unwrap();
    // Adding $20 at 1x raises margin ratio from 9.5% -> ~11.27% (still < 12%, strictly improves!) -> ALLOWED!
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::OpenOrModifyPerp {
            direction: DIR_LONG_YES,
            collateral_e6: 20_000_000,
            leverage_bps: 10_000,
            limit_prob_e9: 0,
        },
    )
    .unwrap();

    // 4. P1-03: Stranded bad_debt_e6 cleared via SetProtocolPaused(1 -> 0) even with open unprofitable pos,
    //    AND uncollected close_fee (0 <= equity < close_fee) accrues ZERO bad_debt_e6,
    //    AND flat-book auto-absorption clears bad_debt_e6 when total_locked_perp_collateral == 0!
    let mut cfg_bd = bank.get_config();
    cfg_bd.bad_debt_e6 = 500_000_000; // $500 stranded bad debt while trader is open & unprofitable
    bank.accounts.get_mut(&config_pda).unwrap().data = borsh::to_vec(&cfg_bd).unwrap();
    let ins_pre_recover = bank.get_config().insurance_vault_usdc;
    bank.execute(
        &[(admin, true, true), (config_pda, false, true)],
        &PulseInstruction::SetProtocolPaused { paused: 1 },
    )
    .unwrap();
    bank.execute(
        &[(admin, true, true), (config_pda, false, true)],
        &PulseInstruction::SetProtocolPaused { paused: 0 },
    )
    .unwrap();
    assert_eq!(bank.get_config().bad_debt_e6, 0, "Admin recovery unpause cleared stranded bad debt!");
    assert_eq!(
        bank.get_config().insurance_vault_usdc,
        ins_pre_recover - 500_000_000
    );

    // Close trader with tiny positive equity (0 < equity < close_fee): bad_debt MUST stay 0!
    let mut tp2 = bank.get_perp(0, &trader);
    let close_spot = bank.get_market(0).last_prob_e9.min(bank.get_market(0).ewma_mark_prob_e9);
    // Set entry so raw_pnl = -(coll - 100_000) => equity ~= +$0.10 < close_fee (~$0.51)
    let target_loss_e9 = ((tp2.collateral_e6 as u128 - 100_000) * 1_000_000_000u128
        / (tp2.size_e6 as u128)) as u64;
    tp2.entry_prob_e9 = (close_spot + target_loss_e9).min(999_000_000);
    bank.accounts.get_mut(&t_perp).unwrap().data = borsh::to_vec(&tp2).unwrap();
    bank.execute(
        &[
            (trader, true, true),
            (config_pda, false, true),
            (t_u, false, true),
            (mkt, false, true),
            (t_perp, false, true),
        ],
        &PulseInstruction::ClosePerp { min_payout_e6: 0 },
    )
    .unwrap();
    assert_eq!(
        bank.get_config().bad_debt_e6,
        0,
        "Uncollected close_fee must NEVER accrue bad_debt_e6!"
    );

    // 5. P1-02: Resolved losing-direction perp with positive net funding profit preserved in BOTH
    //    LiquidatePerp (resolved sweep) AND ClaimSettled (!is_winner branch)!
    for &(w, u, p) in &[
        (short_fund_a, sa_u, sa_perp),
        (short_fund_b, sb_u, sb_perp),
    ] {
        bank.execute(
            &[
                (w, true, true),
                (config_pda, false, true),
                (u, false, true),
                (mkt, false, true),
                (p, false, true),
                (system_program::ID, false, false),
            ],
            &PulseInstruction::OpenOrModifyPerp {
                direction: DIR_SHORT_YES,
                collateral_e6: 200_000_000,
                leverage_bps: 10_000, // $200 Short @ ~0.60
                limit_prob_e9: 0,
            },
        )
        .unwrap();
    }
    // Give Shorts massive positive funding (+$150 each -> price loss at YES=1.0 is ~-$80 => net_pnl ~+$70!)
    let mut m_f = bank.get_market(0);
    m_f.cum_funding_e9 += 750_000_000;
    m_f.last_funding_ts = expiry_ts;
    bank.accounts.get_mut(&mkt).unwrap().data = borsh::to_vec(&m_f).unwrap();
    // Seed $20 existing bad debt to verify haircut applies cleanly to funding profit!
    let mut cfg_hc = bank.get_config();
    cfg_hc.bad_debt_e6 = 20_000_000;
    bank.accounts.get_mut(&config_pda).unwrap().data = borsh::to_vec(&cfg_hc).unwrap();

    // Resolve YES
    bank.now_ts = expiry_ts;
    bank.execute(
        &[
            (admin, true, true),
            (config_pda, false, true),
            (mkt, false, true),
        ],
        &PulseInstruction::ResolveMarket {
            outcome: STATUS_RESOLVED_YES,
            settled_spot_e6: 180_000_000,
        },
    )
    .unwrap();

    // Direct ClaimSettled by short_fund_b while short_fund_a is unswept MUST fail with LosersNotSwept!
    assert_eq!(
        bank.execute(
            &[
                (short_fund_b, true, true),
                (config_pda, false, true),
                (sb_u, false, true),
                (mkt, false, true),
                (sb_spot, false, true),
                (sb_perp, false, true),
            ],
            &PulseInstruction::ClaimSettled,
        )
        .unwrap_err(),
        PulseError::LosersNotSwept.into()
    );

    // Keeper sweeps short_fund_a via resolved LiquidatePerp: preserves profit (minus $20 haircut), bounty == 0!
    bank.execute(
        &[
            (keeper, true, true),
            (config_pda, false, true),
            (k_u, false, true),
            (mkt, false, true),
            (sa_perp, false, true),
            (system_program::ID, false, false),
        ],
        &PulseInstruction::LiquidatePerp,
    )
    .unwrap();
    assert_eq!(bank.get_user(&keeper).usdc_balance, 0, "bounty == 0 on funding winner!");
    let sa_after_sweep = bank.get_perp(0, &short_fund_a);
    assert_eq!(sa_after_sweep.size_e6, 0);
    assert_eq!(sa_after_sweep.is_open, 1);
    assert!(
        sa_after_sweep.collateral_e6 > 240_000_000,
        "Net funding profit preserved on swept loser! coll={}",
        sa_after_sweep.collateral_e6
    );
    assert_eq!(bank.get_config().bad_debt_e6, 0);

    // short_fund_a reclaims full preserved collateral + profit cleanly!
    let sa_bal_pre = bank.get_user(&short_fund_a).usdc_balance;
    bank.execute(
        &[
            (short_fund_a, true, true),
            (config_pda, false, true),
            (sa_u, false, true),
            (mkt, false, true),
            (sa_spot, false, true),
            (sa_perp, false, true),
        ],
        &PulseInstruction::ClaimSettled,
    )
    .unwrap();
    assert_eq!(
        bank.get_user(&short_fund_a).usdc_balance,
        sa_bal_pre + sa_after_sweep.collateral_e6
    );

    // short_fund_b (now last loser, unresolved_losing_oi == pos.size_e6) claims directly with full funding profit!
    let sb_bal_pre = bank.get_user(&short_fund_b).usdc_balance;
    bank.execute(
        &[
            (short_fund_b, true, true),
            (config_pda, false, true),
            (sb_u, false, true),
            (mkt, false, true),
            (sb_spot, false, true),
            (sb_perp, false, true),
        ],
        &PulseInstruction::ClaimSettled,
    )
    .unwrap();
    assert!(
        bank.get_user(&short_fund_b).usdc_balance - sb_bal_pre > 260_000_000,
        "Direct ClaimSettled preserves funding-profitable loser profit!"
    );
    assert_eq!(bank.get_market(0).unresolved_losing_oi_e6, 0);
    assert_eq!(bank.get_config().total_locked_perp_collateral_e6, 0);
}
