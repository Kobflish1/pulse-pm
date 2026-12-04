use solana_program::program_error::ProgramError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum PulseError {
    InvalidInstructionData = 6000,
    InvalidAccountTag = 6001,
    InvalidAccountOwner = 6002,
    InvalidPda = 6003,
    MissingRequiredSigner = 6004,
    AccountAlreadyInitialized = 6005,
    AccountNotInitialized = 6006,
    InvalidSystemProgram = 6007,
    MathOverflow = 6008,
    MathUnderflow = 6009,
    DivisionByZero = 6010,
    InvalidParameter = 6011,
    FaucetLimitExceeded = 6012,
    InvalidMarketId = 6013,
    MarketNotActive = 6014,
    MarketNotResolved = 6015,
    InsufficientBalance = 6016,
    InsufficientShares = 6017,
    InsufficientLiquidity = 6018,
    SlippageExceeded = 6019,
    ProbabilityOutOfBounds = 6020,
    ZeroAmount = 6021,
    ZeroOutput = 6022,
    InvalidLeverage = 6023,
    PositionAlreadyOpen = 6024,
    PositionNotOpen = 6025,
    PositionHealthy = 6026,
    Unauthorized = 6027,
    NothingToClaim = 6028,
    SolverDidNotConverge = 6029,
    AccountMismatch = 6030,
    AccountNotWritable = 6031,
}

impl From<PulseError> for ProgramError {
    #[inline]
    fn from(e: PulseError) -> Self {
        ProgramError::Custom(e as u32)
    }
}
