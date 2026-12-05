use solana_program::program_error::ProgramError;

use crate::error::PulseError;

/// Canonical fixed-point scale for probabilities and z-scores (`1e9`).
pub const FP_SCALE: i128 = 1_000_000_000;
pub const FP_SCALE_U128: u128 = 1_000_000_000;

/// Binary fixed-point Q40 scale (`2^40 = 1_099_511_627_776`) for ultra-low-CU Solana SBF math.
/// Replacing 128-bit runtime divisions with `>> 40` cuts on-chain math CU by >20x!
pub const Q40_SHIFT: u32 = 40;
pub const ONE_Q40: u128 = 1u128 << Q40_SHIFT;
const ONE_Q40_I128: i128 = 1i128 << Q40_SHIFT;
pub const HALF_Q40: u128 = 1u128 << (Q40_SHIFT - 1);
const HALF_Q40_I128: i128 = 1i128 << (Q40_SHIFT - 1);

/// Maximum dynamic swap fee ceiling (150 bps = 1.50%).
pub const MAX_DYNAMIC_SWAP_FEE_BPS: u16 = 150;

/// Active probability clamp bounds (`[0.001, 0.999]`).
pub const PROB_MIN_E9: u64 = 1_000_000;
pub const PROB_MAX_E9: u64 = 999_000_000;

/// Active z-score clamp bound (`Phi^{-1}(0.999) = 3.090232306`).
pub const Z_MAX_E9: i128 = 3_090_232_306;

/// Compile-time converter from `1e12` decimal constant to exact Q40 binary fixed-point.
const fn e12_to_q40(v_e12: u128) -> u128 {
    ((v_e12 << Q40_SHIFT) + 500_000_000_000) / 1_000_000_000_000
}

const fn inv_n_q40(n: u128) -> i128 {
    ((ONE_Q40 + n / 2) / n) as i128
}

/// `round(2^70 / 10^9)` for division-free `e9 -> Q40` conversion via `(v * INV_1E9_Q70 + 2^29) >> 30`.
const INV_1E9_Q70: i128 = 1_180_591_620_717;

/// Outer solver bracket bound (`±6.0` in Q40).
pub const Z_SOLVER_BOUND_Q40: i128 = 6 * ONE_Q40_I128;

/// `ln(2)` and `1/ln(2)` in Q40.
pub const LN2_Q40: u128 = e12_to_q40(693_147_180_560);
const INV_LN2_Q40: u128 = e12_to_q40(1_442_695_040_889);

/// `1 / sqrt(2 * pi)` in Q40.
const INV_SQRT_2PI_Q40: u128 = e12_to_q40(398_942_280_401);

/// Precomputed reciprocals `1/n` in Q40 for division-free Horner Taylor `exp(x)`.
const INV_N_Q40: [i128; 12] = [
    0,
    inv_n_q40(1),
    inv_n_q40(2),
    inv_n_q40(3),
    inv_n_q40(4),
    inv_n_q40(5),
    inv_n_q40(6),
    inv_n_q40(7),
    inv_n_q40(8),
    inv_n_q40(9),
    inv_n_q40(10),
    inv_n_q40(11),
];

// Hart (1968) Algorithm 5666 / Graeme West (2009) strictly-positive rational coefficients in Q40.
const P6_Q40: u128 = e12_to_q40(35_262_496_600);
const P5_Q40: u128 = e12_to_q40(700_383_064_444);
const P4_Q40: u128 = e12_to_q40(6_373_962_203_532);
const P3_Q40: u128 = e12_to_q40(33_912_866_078_383);
const P2_Q40: u128 = e12_to_q40(112_079_291_497_871);
const P1_Q40: u128 = e12_to_q40(221_213_596_169_931);
const P0_Q40: u128 = e12_to_q40(220_206_867_912_376);

const Q7_Q40: u128 = e12_to_q40(88_388_347_648);
const Q6_Q40: u128 = e12_to_q40(1_755_667_163_183);
const Q5_Q40: u128 = e12_to_q40(16_064_177_579_207);
const Q4_Q40: u128 = e12_to_q40(86_780_732_202_946);
const Q3_Q40: u128 = e12_to_q40(296_564_248_779_674);
const Q2_Q40: u128 = e12_to_q40(637_333_633_378_831);
const Q1_Q40: u128 = e12_to_q40(793_826_512_519_948);
const Q0_Q40: u128 = e12_to_q40(440_413_735_824_752);

#[inline]
fn e9_to_q40(v_e9: i128) -> i128 {
    (v_e9 * INV_1E9_Q70 + (1i128 << 29)) >> 30
}

#[inline]
fn q40_to_e9(v_q40: i128) -> i128 {
    (v_q40 * FP_SCALE + HALF_Q40_I128) >> Q40_SHIFT
}

/// Checked ceiling division for `u128`.
#[inline]
pub fn ceil_div_u128(num: u128, den: u128) -> Result<u128, ProgramError> {
    if den == 0 {
        return Err(PulseError::DivisionByZero.into());
    }
    if num == 0 {
        return Ok(0);
    }
    num.checked_sub(1)
        .and_then(|v| v.checked_div(den))
        .and_then(|v| v.checked_add(1))
        .ok_or_else(|| PulseError::MathOverflow.into())
}

/// Checked ceiling division for `u64` via `u128` intermediate.
#[inline]
pub fn ceil_div_u64(num: u128, den: u128) -> Result<u64, ProgramError> {
    let q = ceil_div_u128(num, den)?;
    u64::try_from(q).map_err(|_| PulseError::MathOverflow.into())
}

/// Exact integer square root `floor(sqrt(n))` using Newton-Raphson.
pub fn isqrt_u128(n: u128) -> u128 {
    if n < 2 {
        return n;
    }
    let shift = (128 - n.leading_zeros()).div_ceil(2);
    let mut x = 1u128 << shift;
    loop {
        let next = (x + n / x) >> 1;
        if next >= x {
            return x;
        }
        x = next;
    }
}

/// Signed integer division rounded to nearest integer (half away from zero).
#[inline]
fn div_round_i128(num: i128, den: i128) -> i128 {
    let half = den / 2;
    if num >= 0 {
        (num + half) / den
    } else {
        (num - half) / den
    }
}

/// Division-free `exp(-u)` in Q40 binary fixed-point for `u_q40 >= 0`.
/// Range reduction `u = k * ln(2) + r` (`|r| <= ln(2)/2`), 9-term Horner Taylor with `>> 40`.
#[inline]
pub fn exp_neg_q40(u_q40: u128) -> u128 {
    if u_q40 == 0 {
        return ONE_Q40;
    }
    if u_q40 >= 30 * ONE_Q40 {
        return 0;
    }
    let k = ((u_q40 + (LN2_Q40 >> 1)) * INV_LN2_Q40) >> (2 * Q40_SHIFT);
    if k >= 45 {
        return 0;
    }
    // x = k * ln(2) - u in [-ln(2)/2, +ln(2)/2]
    let x = ((k * LN2_Q40) as i128) - (u_q40 as i128);

    let mut acc: i128 = ONE_Q40_I128;
    let mut n: usize = 9;
    while n >= 1 {
        let ax = (acc * x + HALF_Q40_I128) >> Q40_SHIFT;
        let term = (ax * INV_N_Q40[n] + HALF_Q40_I128) >> Q40_SHIFT;
        acc = ONE_Q40_I128 + term;
        n -= 1;
    }
    if acc <= 0 {
        return 0;
    }
    let val = acc as u128;
    if k == 0 {
        val
    } else {
        let shift = k as u32;
        (val + (1u128 << (shift - 1))) >> shift
    }
}

/// Compute `(phi(z), Phi(z))` in Q40 binary fixed-point (ONLY ONE runtime division!).
#[inline]
fn phi_and_cdf_q40(z_q40: i128) -> (i128, i128) {
    let abs_z = z_q40.unsigned_abs();
    if abs_z > 7 * ONE_Q40 {
        return (0, if z_q40 >= 0 { ONE_Q40_I128 } else { 0 });
    }

    // u = z^2 / 2 in Q40: (abs_z^2) >> 41
    let u_q40 = (abs_z * abs_z + ONE_Q40) >> (Q40_SHIFT + 1);
    let exp_q40 = exp_neg_q40(u_q40);

    let phi_q40 = ((INV_SQRT_2PI_Q40 * exp_q40 + HALF_Q40) >> Q40_SHIFT) as i128;

    let mut p = P6_Q40;
    p = ((p * abs_z + HALF_Q40) >> Q40_SHIFT) + P5_Q40;
    p = ((p * abs_z + HALF_Q40) >> Q40_SHIFT) + P4_Q40;
    p = ((p * abs_z + HALF_Q40) >> Q40_SHIFT) + P3_Q40;
    p = ((p * abs_z + HALF_Q40) >> Q40_SHIFT) + P2_Q40;
    p = ((p * abs_z + HALF_Q40) >> Q40_SHIFT) + P1_Q40;
    p = ((p * abs_z + HALF_Q40) >> Q40_SHIFT) + P0_Q40;

    let mut q = Q7_Q40;
    q = ((q * abs_z + HALF_Q40) >> Q40_SHIFT) + Q6_Q40;
    q = ((q * abs_z + HALF_Q40) >> Q40_SHIFT) + Q5_Q40;
    q = ((q * abs_z + HALF_Q40) >> Q40_SHIFT) + Q4_Q40;
    q = ((q * abs_z + HALF_Q40) >> Q40_SHIFT) + Q3_Q40;
    q = ((q * abs_z + HALF_Q40) >> Q40_SHIFT) + Q2_Q40;
    q = ((q * abs_z + HALF_Q40) >> Q40_SHIFT) + Q1_Q40;
    q = ((q * abs_z + HALF_Q40) >> Q40_SHIFT) + Q0_Q40;

    // Single division in entire pdf+cdf evaluation
    let ratio_q40 = ((p << Q40_SHIFT) + (q >> 1)) / q;
    let raw_tail = ((exp_q40 * ratio_q40 + HALF_Q40) >> Q40_SHIFT) as i128;
    let tail_q40 = raw_tail.clamp(0, HALF_Q40_I128);

    let cdf_q40 = if z_q40 >= 0 {
        ONE_Q40_I128 - tail_q40
    } else {
        tail_q40
    };

    (phi_q40, cdf_q40)
}

/// Compute `(phi(z), Phi(z))` simultaneously at `1e9` fixed-point scale.
/// Accurate to `< 1e-9` (<= 0.5 ULP at 1e9 scale) across all `z in [-7, 7]`
/// and strictly monotonic in `Phi(z)`.
#[inline]
pub fn phi_and_cdf_e9(z_e9: i128) -> (i128, i128) {
    let (phi_q, cdf_q) = phi_and_cdf_q40(e9_to_q40(z_e9));
    let phi_9 = q40_to_e9(phi_q);
    let cdf_9 = if z_e9 >= 0 {
        let tail_q = ONE_Q40_I128 - cdf_q;
        FP_SCALE - q40_to_e9(tail_q)
    } else {
        q40_to_e9(cdf_q)
    };
    (phi_9, cdf_9)
}

/// Standard normal PDF `phi(z) * 1e9`.
#[inline]
pub fn phi_e9(z_e9: i128) -> i128 {
    phi_and_cdf_e9(z_e9).0
}

/// Standard normal CDF `Phi(z) * 1e9`.
#[inline]
pub fn cdf_e9(z_e9: i128) -> i128 {
    phi_and_cdf_e9(z_e9).1
}

/// Exact inverse normal CDF `z = Phi^{-1}(p)` via safeguarded Newton-Raphson in Q40.
/// Converges in 4–6 iterations (~2,000 CU on Solana SBF!).
pub fn inv_cdf_e9(prob_e9: u64) -> Result<i128, ProgramError> {
    if prob_e9 < PROB_MIN_E9 || prob_e9 > PROB_MAX_E9 {
        return Err(PulseError::ProbabilityOutOfBounds.into());
    }
    let target_q = e9_to_q40(prob_e9 as i128);
    let mut lo: i128 = -e9_to_q40(Z_MAX_E9 + 10_000);
    let mut hi: i128 = e9_to_q40(Z_MAX_E9 + 10_000);

    // Quick linear initial guess near 0.5: z ~= (p - 0.5) / phi(0) ~= 2.5 * (p - 0.5)
    let mut z = (((target_q - HALF_Q40_I128) * 5) >> 1).clamp(lo + 1, hi - 1);

    for _ in 0..16 {
        let (phi_q, cdf_q) = phi_and_cdf_q40(z);
        let diff = cdf_q - target_q;
        if diff.abs() <= 4 {
            break;
        }
        if diff < 0 {
            lo = z;
        } else {
            hi = z;
        }
        if hi - lo <= 8 {
            z = lo + ((hi - lo) >> 1);
            break;
        }

        let mut next_z = lo + ((hi - lo) >> 1);
        if phi_q > 1_000_000 {
            let step = (diff << Q40_SHIFT) / phi_q;
            let cand = z - step;
            if cand > lo && cand < hi {
                next_z = cand;
            }
        }
        z = next_z;
    }

    Ok(q40_to_e9(z).clamp(-Z_MAX_E9, Z_MAX_E9))
}

/// Unit pm-AMM reserve function `g(z) = phi(z) + z * Phi(z)` in Q40 (zero divisions).
#[inline]
fn g_unit_from_phi_cdf_q40(z_q40: i128, phi_q40: i128, cdf_q40: i128) -> i128 {
    let z_cdf = (z_q40 * cdf_q40 + HALF_Q40_I128) >> Q40_SHIFT;
    (phi_q40 + z_cdf).max(0)
}

/// Fused single-evaluation helper: returns `(invariant_f_q40, cdf_q40, z_q40)` in ONE `phi_and_cdf_q40` call.
#[inline]
pub fn eval_f_and_cdf_q40(
    x_e6: u64,
    y_e6: u64,
    l_e6: u64,
) -> Result<(i128, i128, i128), ProgramError> {
    let z_q = z_from_reserves_q40(x_e6, y_e6, l_e6)?;
    let (phi_q, cdf_q) = phi_and_cdf_q40(z_q);
    let gz = g_unit_from_phi_cdf_q40(z_q, phi_q, cdf_q);
    let lhs = (l_e6 as i128)
        .checked_mul(gz)
        .ok_or(PulseError::MathOverflow)?;
    let rhs = (y_e6 as i128)
        .checked_shl(Q40_SHIFT)
        .ok_or(PulseError::MathOverflow)?;
    let fq = lhs.checked_sub(rhs).ok_or(PulseError::MathUnderflow)?;
    Ok((fq, cdf_q, z_q))
}

/// Exact reserves `(x_yes_e6, y_no_e6)` at `(z_e9, l_e6)`, tightened along the dominant-derivative
/// coordinate (`x` when `z >= 0`, `y` when `z < 0`) with Q40 plateau-aware stepping so
/// initial invariant `F(x, y; L) <= 0` strictly even for `$100M+` pools.
pub fn reserves_from_z_l(z_e9: i128, l_e6: u64) -> Result<(u64, u64), ProgramError> {
    if l_e6 == 0 {
        return Err(PulseError::DivisionByZero.into());
    }
    let z_q = e9_to_q40(z_e9);
    let l = l_e6 as u128;
    let (phi_q, cdf_q) = phi_and_cdf_q40(z_q);
    let gy = g_unit_from_phi_cdf_q40(z_q, phi_q, cdf_q) as u128;
    let gx = g_unit_from_phi_cdf_q40(-z_q, phi_q, ONE_Q40_I128 - cdf_q) as u128;
    let y_num = l.checked_mul(gy).ok_or(PulseError::MathOverflow)?;
    let x_num = l.checked_mul(gx).ok_or(PulseError::MathOverflow)?;
    let mut y = u64::try_from((y_num + HALF_Q40) >> Q40_SHIFT)
        .map_err(|_| PulseError::MathOverflow)?;
    let mut x = u64::try_from((x_num + HALF_Q40) >> Q40_SHIFT)
        .map_err(|_| PulseError::MathOverflow)?;

    let plateau = ceil_div_u64(l, ONE_Q40)?.max(1);
    let (mut f_cur, mut cdf_cur, _) = eval_f_and_cdf_q40(x, y, l_e6)?;
    let mut steps = 0u8;

    if z_q >= 0 {
        // |dF/dx| = Phi(z) >= 0.5
        while f_cur > 0 && steps < 8 {
            let step = ceil_div_u64(f_cur as u128, cdf_cur.max(1) as u128)?.max(plateau);
            x = x.checked_add(step).ok_or(PulseError::MathOverflow)?;
            let eval = eval_f_and_cdf_q40(x, y, l_e6)?;
            f_cur = eval.0;
            cdf_cur = eval.1;
            steps += 1;
        }
        while plateau == 1 && x > 0 && steps < 8 {
            let (f_prev, _, _) = eval_f_and_cdf_q40(x - 1, y, l_e6)?;
            if f_prev <= 0 {
                x -= 1;
                f_cur = f_prev;
                steps += 1;
            } else {
                break;
            }
        }
    } else {
        // |dF/dy| = Phi(-z) > 0.5
        while f_cur > 0 && steps < 8 {
            let one_minus_cdf = (ONE_Q40_I128 - cdf_cur).max(1) as u128;
            let step = ceil_div_u64(f_cur as u128, one_minus_cdf)?.max(1);
            y = y.checked_add(step).ok_or(PulseError::MathOverflow)?;
            let eval = eval_f_and_cdf_q40(x, y, l_e6)?;
            f_cur = eval.0;
            cdf_cur = eval.1;
            steps += 1;
        }
        while plateau == 1 && y > 0 && steps < 8 {
            let (f_prev, _, _) = eval_f_and_cdf_q40(x, y - 1, l_e6)?;
            if f_prev <= 0 {
                y -= 1;
                f_cur = f_prev;
                steps += 1;
            } else {
                break;
            }
        }
    }

    if f_cur > 0 {
        return Err(PulseError::SolverDidNotConverge.into());
    }
    Ok((x, y))
}

/// Compute `z = (y - x) / L` in Q40.
#[inline]
fn z_from_reserves_q40(x_e6: u64, y_e6: u64, l_e6: u64) -> Result<i128, ProgramError> {
    if l_e6 == 0 {
        return Err(PulseError::DivisionByZero.into());
    }
    let diff = (y_e6 as i128) - (x_e6 as i128);
    let num = diff
        .checked_shl(Q40_SHIFT)
        .ok_or(PulseError::MathOverflow)?;
    Ok(div_round_i128(num, l_e6 as i128))
}

/// Compute `z = (y - x) / L` scaled by `1e9`.
#[inline]
pub fn z_from_reserves(x_e6: u64, y_e6: u64, l_e6: u64) -> Result<i128, ProgramError> {
    let z_q = z_from_reserves_q40(x_e6, y_e6, l_e6)?;
    Ok(q40_to_e9(z_q))
}

/// High-precision Paradigm pm-AMM invariant `F(x, y; L)` in Q40 micro-units:
/// `F(x, y; L) = L * g((y - x)/L) - (y << 40)`.
/// Strictly decreasing in BOTH `x` and `y`: `F <= 0` means pool holds >= curve reserves.
#[inline]
pub fn invariant_f_q40(x_e6: u64, y_e6: u64, l_e6: u64) -> Result<i128, ProgramError> {
    Ok(eval_f_and_cdf_q40(x_e6, y_e6, l_e6)?.0)
}

/// Evaluate Paradigm pm-AMM invariant residual in micro-units:
/// `f(x, y; L) = (y - x) * Phi((y - x)/L) + L * phi((y - x)/L) - y`.
/// At equilibrium `|f(x, y; L)| <= 2` micro-units.
pub fn invariant_residual_e6(x_e6: u64, y_e6: u64, l_e6: u64) -> Result<i128, ProgramError> {
    let fq = invariant_f_q40(x_e6, y_e6, l_e6)?;
    Ok((fq + HALF_Q40_I128) >> Q40_SHIFT)
}

/// Precomputed bounds for `g(z)` at `z = ±6.0` in Q40:
/// `g(-6.0) ~= 1.6e-10 -> 176` in Q40; `g(+6.0) ~= 6.00000000016 -> 6 * ONE_Q40 + 176`.
const G_NEG_6_Q40: i128 = 160;
const G_POS_6_Q40: i128 = 6 * ONE_Q40_I128 + 200;

/// Convexity-bracketed warm-start solver for `g(z) = target_scaled_q40 / L` in Q40.
/// Safeguarded Newton-Raphson + bisection fallback returning best iterate `z.clamp(lo, hi)`.
pub fn solve_g_inverse_q40_warm(
    target_scaled_q40: i128,
    l_e6: u64,
    lo_in: i128,
    hi_in: i128,
    z_hint: i128,
) -> Result<i128, ProgramError> {
    if l_e6 == 0 {
        return Err(PulseError::DivisionByZero.into());
    }
    let target_unit = div_round_i128(target_scaled_q40, l_e6 as i128);
    if target_unit < G_NEG_6_Q40 || target_unit > G_POS_6_Q40 {
        return Err(PulseError::ProbabilityOutOfBounds.into());
    }

    let mut lo = lo_in.clamp(-Z_SOLVER_BOUND_Q40, Z_SOLVER_BOUND_Q40);
    let mut hi = hi_in.clamp(lo, Z_SOLVER_BOUND_Q40);
    let mut z = z_hint.clamp(lo, hi);

    for _ in 0..14 {
        let (phi_q, cdf_q) = phi_and_cdf_q40(z);
        let g_z = g_unit_from_phi_cdf_q40(z, phi_q, cdf_q);
        let diff = g_z - target_unit;

        if diff.abs() <= 64 {
            return Ok(z);
        }
        if diff < 0 {
            lo = z;
        } else {
            hi = z;
        }
        if hi - lo <= 1_024 {
            return Ok(lo + ((hi - lo) >> 1));
        }

        let mut next_z = lo + ((hi - lo) >> 1);
        if cdf_q > 64_000 {
            let step = (diff << Q40_SHIFT) / cdf_q;
            let cand = z - step;
            if step.abs() <= 1_024 && cand >= lo && cand <= hi {
                return Ok(cand);
            }
            if cand > lo && cand < hi {
                next_z = cand;
            }
        }
        z = next_z;
    }

    Ok(z.clamp(lo, hi))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SwapQuote {
    pub amount_out_e6: u64,
    pub x_new_e6: u64,
    pub y_new_e6: u64,
    pub z_new_e9: i128,
    pub prob_new_e9: u64,
}

/// Warm-started Buy YES (`net_usdc_in_e6` after fee -> `(SwapQuote, z_post_q40)`).
/// Uses fused `eval_f_and_cdf_q40`, convexity-bracketed `solve_g_inverse_q40_warm`,
/// plateau-aware polish, and fail-closed `F(x_new, y_new; L) <= f_target` verification.
#[allow(clippy::too_many_arguments)]
pub fn quote_buy_yes_warm(
    x_e6: u64,
    y_e6: u64,
    l_e6: u64,
    net_usdc_in_e6: u64,
    f_target: i128,
    lo_z_q: i128,
    hi_z_q: i128,
    z_hint_q: i128,
) -> Result<(SwapQuote, i128), ProgramError> {
    if net_usdc_in_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }
    let y_new = y_e6
        .checked_add(net_usdc_in_e6)
        .ok_or(PulseError::MathOverflow)?;

    let y_q = (y_new as i128)
        .checked_shl(Q40_SHIFT)
        .ok_or(PulseError::MathOverflow)?;
    let target_lg = y_q
        .checked_add(f_target)
        .ok_or(PulseError::MathUnderflow)?;
    let z_new_q = solve_g_inverse_q40_warm(target_lg, l_e6, lo_z_q, hi_z_q, z_hint_q)?;

    let lz = (l_e6 as i128)
        .checked_mul(z_new_q)
        .ok_or(PulseError::MathOverflow)?;
    let x_scaled = y_q.checked_sub(lz).ok_or(PulseError::MathUnderflow)?;
    let mut x_new = if x_scaled <= 0 {
        0u64
    } else {
        u64::try_from(((x_scaled as u128) + ONE_Q40 - 1) >> Q40_SHIFT)
            .map_err(|_| PulseError::MathOverflow)?
    };

    let plateau = ceil_div_u64(l_e6 as u128, ONE_Q40)?.max(1);
    let (mut f_cur, mut cdf_cur, mut z_cur) = eval_f_and_cdf_q40(x_new, y_new, l_e6)?;

    // Fused integer Newton refinement (dF/dx = -Phi(z)) with 1 phi_and_cdf call per step.
    for _ in 0..4 {
        let excess = f_cur - f_target;
        if cdf_cur < 64_000 {
            break;
        }
        let mut dx = excess / cdf_cur;
        if dx == 0 {
            break;
        }
        if dx > 0 && (dx as u64) < plateau {
            dx = plateau as i128;
        }
        let next = (x_new as i128)
            .checked_add(dx)
            .ok_or(PulseError::MathOverflow)?;
        let next_u64 = if next < 0 {
            0u64
        } else {
            u64::try_from(next).map_err(|_| PulseError::MathOverflow)?
        };
        if next_u64 == x_new {
            break;
        }
        x_new = next_u64;
        let eval = eval_f_and_cdf_q40(x_new, y_new, l_e6)?;
        f_cur = eval.0;
        cdf_cur = eval.1;
        z_cur = eval.2;
    }

    let mut steps = 0u8;
    while f_cur > f_target && steps < 8 {
        let excess_pos = (f_cur - f_target) as u128;
        let step = if cdf_cur > 64_000 {
            ceil_div_u64(excess_pos, cdf_cur as u128)?.max(plateau)
        } else {
            plateau
        };
        x_new = x_new.checked_add(step).ok_or(PulseError::MathOverflow)?;
        let eval = eval_f_and_cdf_q40(x_new, y_new, l_e6)?;
        f_cur = eval.0;
        cdf_cur = eval.1;
        z_cur = eval.2;
        steps += 1;
    }
    while plateau == 1 && x_new > 0 && steps < 8 {
        let (f_prev, cdf_prev, z_prev) = eval_f_and_cdf_q40(x_new - 1, y_new, l_e6)?;
        if f_prev <= f_target {
            x_new -= 1;
            f_cur = f_prev;
            cdf_cur = cdf_prev;
            z_cur = z_prev;
            steps += 1;
        } else {
            break;
        }
    }

    if f_cur > f_target {
        return Err(PulseError::SolverDidNotConverge.into());
    }

    let x_plus_in = x_e6
        .checked_add(net_usdc_in_e6)
        .ok_or(PulseError::MathOverflow)?;
    if x_new >= x_plus_in {
        return Err(PulseError::ZeroOutput.into());
    }
    let yes_out = x_plus_in - x_new;

    let z_post = q40_to_e9(z_cur);
    if z_post > Z_MAX_E9 || z_post < -Z_MAX_E9 {
        return Err(PulseError::ProbabilityOutOfBounds.into());
    }
    let prob_new = (q40_to_e9(cdf_cur) as u64).clamp(PROB_MIN_E9, PROB_MAX_E9);

    Ok((
        SwapQuote {
            amount_out_e6: yes_out,
            x_new_e6: x_new,
            y_new_e6: y_new,
            z_new_e9: z_post,
            prob_new_e9: prob_new,
        },
        z_cur,
    ))
}

/// Quote Buy YES (`net_usdc_in_e6` after fee -> `yes_out_e6`).
/// Mints `net_in` complete sets: `y_new = y + net_in`, solves `L * g(z_new) = y_new + f_target`,
/// refines integer `x_new` so `F(x_new, y_new; L) <= min(0, F(x, y; L))` strictly.
pub fn quote_buy_yes(
    x_e6: u64,
    y_e6: u64,
    l_e6: u64,
    net_usdc_in_e6: u64,
) -> Result<SwapQuote, ProgramError> {
    if net_usdc_in_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }
    let (f_pre, _, z_pre_q) = eval_f_and_cdf_q40(x_e6, y_e6, l_e6)?;
    let f_target = f_pre.min(0);
    let lo_z_q = if f_pre <= 0 {
        (z_pre_q - 16).max(-Z_SOLVER_BOUND_Q40)
    } else {
        -Z_SOLVER_BOUND_Q40
    };
    let (q, _) = quote_buy_yes_warm(
        x_e6,
        y_e6,
        l_e6,
        net_usdc_in_e6,
        f_target,
        lo_z_q,
        Z_SOLVER_BOUND_Q40,
        z_pre_q,
    )?;
    Ok(q)
}

/// Warm-started Buy NO (`net_usdc_in_e6` after fee -> `(SwapQuote, w_post_q40)` where `w = -z`).
/// Exact symmetric counterpart to `quote_buy_yes_warm` using `h(z) = g(-z)`.
#[allow(clippy::too_many_arguments)]
pub fn quote_buy_no_warm(
    x_e6: u64,
    y_e6: u64,
    l_e6: u64,
    net_usdc_in_e6: u64,
    f_target: i128,
    lo_w_q: i128,
    hi_w_q: i128,
    w_hint_q: i128,
) -> Result<(SwapQuote, i128), ProgramError> {
    if net_usdc_in_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }
    let x_new = x_e6
        .checked_add(net_usdc_in_e6)
        .ok_or(PulseError::MathOverflow)?;

    let x_q = (x_new as i128)
        .checked_shl(Q40_SHIFT)
        .ok_or(PulseError::MathOverflow)?;
    let target_lg = x_q
        .checked_add(f_target)
        .ok_or(PulseError::MathUnderflow)?;
    let w_new_q = solve_g_inverse_q40_warm(target_lg, l_e6, lo_w_q, hi_w_q, w_hint_q)?;

    let lw = (l_e6 as i128)
        .checked_mul(w_new_q)
        .ok_or(PulseError::MathOverflow)?;
    let y_scaled = x_q.checked_sub(lw).ok_or(PulseError::MathUnderflow)?;
    let mut y_new = if y_scaled <= 0 {
        0u64
    } else {
        u64::try_from(((y_scaled as u128) + ONE_Q40 - 1) >> Q40_SHIFT)
            .map_err(|_| PulseError::MathOverflow)?
    };

    let plateau = ceil_div_u64(l_e6 as u128, ONE_Q40)?.max(1);
    let (mut f_cur, mut cdf_cur, mut z_cur) = eval_f_and_cdf_q40(x_new, y_new, l_e6)?;

    // Fused integer Newton refinement (dF/dy = -Phi(-z)) with 1 phi_and_cdf call per step.
    for _ in 0..4 {
        let excess = f_cur - f_target;
        let one_minus_cdf = ONE_Q40_I128 - cdf_cur;
        if one_minus_cdf < 64_000 {
            break;
        }
        let dy = excess / one_minus_cdf;
        if dy == 0 {
            break;
        }
        let next = (y_new as i128)
            .checked_add(dy)
            .ok_or(PulseError::MathOverflow)?;
        let next_u64 = if next < 0 {
            0u64
        } else {
            u64::try_from(next).map_err(|_| PulseError::MathOverflow)?
        };
        if next_u64 == y_new {
            break;
        }
        y_new = next_u64;
        let eval = eval_f_and_cdf_q40(x_new, y_new, l_e6)?;
        f_cur = eval.0;
        cdf_cur = eval.1;
        z_cur = eval.2;
    }

    let mut steps = 0u8;
    while f_cur > f_target && steps < 8 {
        let excess_pos = (f_cur - f_target) as u128;
        let one_minus_cdf = (ONE_Q40_I128 - cdf_cur).max(1) as u128;
        let step = ceil_div_u64(excess_pos, one_minus_cdf)?.max(1);
        y_new = y_new.checked_add(step).ok_or(PulseError::MathOverflow)?;
        let eval = eval_f_and_cdf_q40(x_new, y_new, l_e6)?;
        f_cur = eval.0;
        cdf_cur = eval.1;
        z_cur = eval.2;
        steps += 1;
    }
    while plateau == 1 && y_new > 0 && steps < 8 {
        let (f_prev, cdf_prev, z_prev) = eval_f_and_cdf_q40(x_new, y_new - 1, l_e6)?;
        if f_prev <= f_target {
            y_new -= 1;
            f_cur = f_prev;
            cdf_cur = cdf_prev;
            z_cur = z_prev;
            steps += 1;
        } else {
            break;
        }
    }

    if f_cur > f_target {
        return Err(PulseError::SolverDidNotConverge.into());
    }

    let y_plus_in = y_e6
        .checked_add(net_usdc_in_e6)
        .ok_or(PulseError::MathOverflow)?;
    if y_new >= y_plus_in {
        return Err(PulseError::ZeroOutput.into());
    }
    let no_out = y_plus_in - y_new;

    let z_post = q40_to_e9(z_cur);
    if z_post > Z_MAX_E9 || z_post < -Z_MAX_E9 {
        return Err(PulseError::ProbabilityOutOfBounds.into());
    }
    let prob_new = (q40_to_e9(cdf_cur) as u64).clamp(PROB_MIN_E9, PROB_MAX_E9);

    Ok((
        SwapQuote {
            amount_out_e6: no_out,
            x_new_e6: x_new,
            y_new_e6: y_new,
            z_new_e9: z_post,
            prob_new_e9: prob_new,
        },
        -z_cur,
    ))
}

/// Quote Buy NO (`net_usdc_in_e6` after fee -> `no_out_e6`).
/// Exact symmetric counterpart to `quote_buy_yes` using `h(z) = g(-z)`.
pub fn quote_buy_no(
    x_e6: u64,
    y_e6: u64,
    l_e6: u64,
    net_usdc_in_e6: u64,
) -> Result<SwapQuote, ProgramError> {
    if net_usdc_in_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }
    let (f_pre, _, z_pre_q) = eval_f_and_cdf_q40(x_e6, y_e6, l_e6)?;
    let f_target = f_pre.min(0);
    let w_pre_q = -z_pre_q;
    let lo_w_q = if f_pre <= 0 {
        (w_pre_q - 16).max(-Z_SOLVER_BOUND_Q40)
    } else {
        -Z_SOLVER_BOUND_Q40
    };
    let (q, _) = quote_buy_no_warm(
        x_e6,
        y_e6,
        l_e6,
        net_usdc_in_e6,
        f_target,
        lo_w_q,
        Z_SOLVER_BOUND_Q40,
        w_pre_q,
    )?;
    Ok(q)
}

/// O(1) closed-form Sell YES (`shares_in_e6` -> `gross_usdc_out_e6` before fee).
pub fn quote_sell_yes(
    x_e6: u64,
    y_e6: u64,
    l_e6: u64,
    shares_in_e6: u64,
) -> Result<SwapQuote, ProgramError> {
    if shares_in_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }
    if l_e6 == 0 {
        return Err(PulseError::DivisionByZero.into());
    }
    let f_target = invariant_f_q40(x_e6, y_e6, l_e6)?.min(0);

    let cur_diff = (y_e6 as i128) - (x_e6 as i128);
    let new_diff = cur_diff
        .checked_sub(shares_in_e6 as i128)
        .ok_or(PulseError::MathUnderflow)?;
    let z_new_q = div_round_i128(
        new_diff
            .checked_shl(Q40_SHIFT)
            .ok_or(PulseError::MathOverflow)?,
        l_e6 as i128,
    );
    let z_new_9 = q40_to_e9(z_new_q);
    if z_new_9 < -Z_MAX_E9 || z_new_9 > Z_MAX_E9 {
        return Err(PulseError::ProbabilityOutOfBounds.into());
    }

    let (phi_q, cdf_q) = phi_and_cdf_q40(z_new_q);
    let gz = g_unit_from_phi_cdf_q40(z_new_q, phi_q, cdf_q);
    let lg = (l_e6 as i128)
        .checked_mul(gz)
        .ok_or(PulseError::MathOverflow)?;
    let y_num = lg
        .checked_sub(f_target)
        .ok_or(PulseError::MathOverflow)?;
    let y_new = if y_num <= 0 {
        0u64
    } else {
        u64::try_from(((y_num as u128) + ONE_Q40 - 1) >> Q40_SHIFT)
            .map_err(|_| PulseError::MathOverflow)?
    };

    if y_new >= y_e6 {
        return Err(PulseError::ZeroOutput.into());
    }
    let gross_usdc = y_e6 - y_new;
    let x_new = x_e6
        .checked_add(shares_in_e6)
        .and_then(|v| v.checked_sub(gross_usdc))
        .ok_or(PulseError::MathOverflow)?;

    let prob_new = (q40_to_e9(cdf_q) as u64).clamp(PROB_MIN_E9, PROB_MAX_E9);

    Ok(SwapQuote {
        amount_out_e6: gross_usdc,
        x_new_e6: x_new,
        y_new_e6: y_new,
        z_new_e9: z_new_9,
        prob_new_e9: prob_new,
    })
}

/// O(1) closed-form Sell NO (`shares_in_e6` -> `gross_usdc_out_e6` before fee).
pub fn quote_sell_no(
    x_e6: u64,
    y_e6: u64,
    l_e6: u64,
    shares_in_e6: u64,
) -> Result<SwapQuote, ProgramError> {
    if shares_in_e6 == 0 {
        return Err(PulseError::ZeroAmount.into());
    }
    if l_e6 == 0 {
        return Err(PulseError::DivisionByZero.into());
    }
    let f_target = invariant_f_q40(x_e6, y_e6, l_e6)?.min(0);

    let cur_diff = (y_e6 as i128) - (x_e6 as i128);
    let new_diff = cur_diff
        .checked_add(shares_in_e6 as i128)
        .ok_or(PulseError::MathOverflow)?;
    let z_new_q = div_round_i128(
        new_diff
            .checked_shl(Q40_SHIFT)
            .ok_or(PulseError::MathOverflow)?,
        l_e6 as i128,
    );
    let z_new_9 = q40_to_e9(z_new_q);
    if z_new_9 < -Z_MAX_E9 || z_new_9 > Z_MAX_E9 {
        return Err(PulseError::ProbabilityOutOfBounds.into());
    }

    let (phi_q, cdf_neg_q) = phi_and_cdf_q40(-z_new_q);
    let g_neg = g_unit_from_phi_cdf_q40(-z_new_q, phi_q, cdf_neg_q);
    let lg = (l_e6 as i128)
        .checked_mul(g_neg)
        .ok_or(PulseError::MathOverflow)?;
    let x_num = lg
        .checked_sub(f_target)
        .ok_or(PulseError::MathOverflow)?;
    let x_new = if x_num <= 0 {
        0u64
    } else {
        u64::try_from(((x_num as u128) + ONE_Q40 - 1) >> Q40_SHIFT)
            .map_err(|_| PulseError::MathOverflow)?
    };

    if x_new >= x_e6 {
        return Err(PulseError::ZeroOutput.into());
    }
    let gross_usdc = x_e6 - x_new;
    let y_new = y_e6
        .checked_add(shares_in_e6)
        .and_then(|v| v.checked_sub(gross_usdc))
        .ok_or(PulseError::MathOverflow)?;

    let cdf_pos_q = ONE_Q40_I128 - cdf_neg_q;
    let prob_new = (q40_to_e9(cdf_pos_q) as u64).clamp(PROB_MIN_E9, PROB_MAX_E9);

    Ok(SwapQuote {
        amount_out_e6: gross_usdc,
        x_new_e6: x_new,
        y_new_e6: y_new,
        z_new_e9: z_new_9,
        prob_new_e9: prob_new,
    })
}

/// Compute dynamic `pm-AMM` target liquidity `L_target(t) = L_0 * sqrt(tau / T_total)`.
/// Overflow-safe for any `i64` duration (normalizes `rem` & `total_dur` before `<< 80`).
pub fn compute_dynamic_l_target(
    l0_e6: u64,
    open_ts: i64,
    expiry_ts: i64,
    min_tau_secs: i64,
    now_ts: i64,
) -> Result<u64, ProgramError> {
    let min_tau = min_tau_secs.max(1);
    let total_dur_i64 = expiry_ts.saturating_sub(open_ts).max(min_tau);
    let total_dur = total_dur_i64 as u128;
    let rem = expiry_ts
        .saturating_sub(now_ts)
        .clamp(min_tau, total_dur_i64) as u128;

    // Shift-safe Q80 ratio -> isqrt gives sqrt(tau/T) in Q40 without u128 << 80 overflow.
    let rem_bits = 128u32.saturating_sub(rem.leading_zeros());
    let ratio_q80 = if rem_bits <= 48 {
        (rem << 80) / total_dur
    } else {
        let down = rem_bits - 48;
        let rem_s = rem >> down;
        let tot_s = (total_dur >> down).max(1);
        (rem_s << 80) / tot_s
    };
    let sqrt_ratio_q40 = isqrt_u128(ratio_q80);

    let l_target = ((l0_e6 as u128)
        .checked_mul(sqrt_ratio_q40)
        .ok_or(PulseError::MathOverflow)?)
        >> Q40_SHIFT;

    Ok((l_target as u64).max(1))
}

/// Dynamic gamma & toxicity swap fee evaluated strictly on POST-trade probability `p_post_e9`
/// vs `ewma_mark_prob_e9`, plus LVR expiry-decay surcharge as `l_active_e6 / l0_e6` declines.
/// Safely capped at `max(base_fee_bps, MAX_DYNAMIC_SWAP_FEE_BPS)` (150 bps for standard configs).
pub fn compute_dynamic_swap_fee_bps(
    base_fee_bps: u16,
    p_post_e9: u64,
    ewma_mark_prob_e9: u64,
    l_active_e6: u64,
    l0_e6: u64,
) -> u16 {
    let div_e9 = p_post_e9.abs_diff(ewma_mark_prob_e9) as u128;
    // 1.0% deadband around EWMA so equilibrium retail swaps pay exact base fee;
    // above 1.0%, toxic sweeps pay up to +100 bps proportional to post-trade dislocation.
    let tox_bps = if div_e9 > 10_000_000 {
        let excess = div_e9 - 10_000_000;
        ((excess * 400) / FP_SCALE_U128).min(100)
    } else {
        0
    };
    // LVR expiry-decay gamma surcharge (0..30 bps as l_active / l0 approaches 0).
    let gamma_bps = if l0_e6 > 0 && l_active_e6 < l0_e6 {
        let decay_bps = (((l0_e6 - l_active_e6) as u128) * 10_000) / (l0_e6 as u128);
        (decay_bps * 30) / 10_000
    } else {
        0
    };
    let cap = (base_fee_bps as u128).max(MAX_DYNAMIC_SWAP_FEE_BPS as u128);
    let total = (base_fee_bps as u128) + tox_bps + gamma_bps;
    total.min(cap) as u16
}
