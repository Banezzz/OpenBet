export type Locale = "zh-CN" | "zh-TW" | "en" | "ja" | "ko";

export interface LocaleMetadata {
  readonly code: Locale;
  readonly nativeLabel: string;
}

/** Supported locales in canonical display order. */
export const LOCALES: readonly LocaleMetadata[] = [
  { code: "zh-CN", nativeLabel: "简体中文" },
  { code: "zh-TW", nativeLabel: "繁體中文" },
  { code: "en", nativeLabel: "English" },
  { code: "ja", nativeLabel: "日本語" },
  { code: "ko", nativeLabel: "한국어" },
] as const;

export type TemplateValue = string | number | bigint;
export type TemplateVariables = Readonly<Record<string, TemplateValue>>;

export interface OutcomeLabelPair {
  outcome1: string;
  outcome2: string;
}

/**
 * Localized messages for every custom error exposed by the v1 contracts and
 * their OpenZeppelin / ERC-20 dependencies. Templates with arguments document
 * their placeholders next to the key.
 */
export interface ErrorMessages {
  ZeroAddress: string;
  ZeroAmount: string;
  InvalidDeadlines: string;
  InvalidOutcome: string;
  /** Placeholders: {expected}, {actual} */
  InvalidStatus: string;
  UnauthorizedCaller: string;
  SelfBetForbidden: string;
  AcceptDeadlinePassed: string;
  ResolveDeadlinePassed: string;
  ResolveDeadlineNotReached: string;
  SignatureExpired: string;
  InvalidSignature: string;
  UnsupportedToken: string;
  UnsupportedTokenTransfer: string;
  AlreadyClaimed: string;
  NothingToClaim: string;
  InvalidNumOutcomes: string;
  BettingClosed: string;
  BettingNotClosed: string;
  PoolNotUnmatched: string;
  MaxStakeExceeded: string;
  InviteExpired: string;
  InvalidInviteSignature: string;

  InvalidWitnessList: string;
  InvalidThreshold: string;
  EarlyResolveNotAllowed: string;
  InsufficientSignatures: string;
  /** Placeholders: {signer} */
  NotAWitness: string;
  /** Placeholders: {signer} */
  DuplicateSigner: string;
  /** Placeholders: {signer} */
  StakedWitnessForbidden: string;
  /** Placeholders: {signer} */
  InvalidWitnessSignature: string;

  UnsupportedOutcomeCount: string;
  InvalidPriceFeed: string;
  InvalidTargetPrice: string;
  InvalidMaxStaleness: string;
  InvalidTouchChallengeWindow: string;
  SequencerDown: string;
  SequencerGracePeriodNotOver: string;
  ExpiryNotReached: string;
  TouchChallengeWindowActive: string;
  InvalidRoundData: string;
  StalePrice: string;
  RoundOutsideWindow: string;
  InvalidNextRound: string;
  TouchConditionNotMet: string;

  InvalidCoreContract: string;
  InvalidMarketKind: string;
  InvalidBondAmount: string;
  InvalidChallengeWindow: string;
  InvalidSettlementBuffer: string;
  InvalidArbiterList: string;
  InvalidArbiterThreshold: string;
  MarketResolverMismatch: string;
  MarketNotOpenForProposal: string;
  PoolUnmatched: string;
  ObservationNotStarted: string;
  EarlyProposeNotAllowed: string;
  ProposalWindowClosed: string;
  ProposalAlreadyExists: string;
  NoExistingProposal: string;
  ProposalNotProposed: string;
  ProposalNotChallenged: string;
  SelfChallengeForbidden: string;
  ChallengeWindowClosed: string;
  ChallengeWindowActive: string;
  MarketAlreadySettled: string;
  ProposalNotFinalized: string;
  ProposalChallengedNotArbitrated: string;
  /** Placeholders: {signer} */
  NotAnArbiter: string;
  /** Placeholders: {signer} */
  DuplicateArbiter: string;
  /** Placeholders: {signer} */
  StakedArbiterForbidden: string;
  /** Placeholders: {signer} */
  InvalidArbiterSignature: string;

  /* v1.2 OpenBetOrder and OpenBetNativeRouter errors */
  InvalidFillLimits: string;
  FillingClosed: string;
  FillingNotClosed: string;
  OrderCapacityExceeded: string;
  BelowMinFill: string;
  FillTooSmall: string;
  OrderAlreadyFilled: string;
  OrderNotUnmatched: string;
  OrderNotPartiallyFilled: string;
  OrderUnmatched: string;
  InvalidMarketStatus: string;
  RouterMismatch: string;
  InvalidPermitAmount: string;
  InvalidMsgValue: string;
  DirectEthTransferForbidden: string;
  EthTransferFailed: string;

  /** Placeholders: {spender}, {allowance}, {needed} */
  ERC20InsufficientAllowance: string;
  /** Placeholders: {sender}, {balance}, {needed} */
  ERC20InsufficientBalance: string;
  /** Placeholders: {approver} */
  ERC20InvalidApprover: string;
  /** Placeholders: {receiver} */
  ERC20InvalidReceiver: string;
  /** Placeholders: {sender} */
  ERC20InvalidSender: string;
  /** Placeholders: {spender} */
  ERC20InvalidSpender: string;
  /** Placeholders: {token} */
  SafeERC20FailedOperation: string;
  ReentrancyGuardReentrantCall: string;
  InvalidShortString: string;
  /** Placeholders: {str} */
  StringTooLong: string;

  UnknownError: string;
  /** Placeholders: {message} */
  UnknownErrorWithDetail: string;

  /** Localized `OpenBetSolanaError` messages keyed by variant name (codes 0..=38). */
  solana: SolanaErrorMessages;
}

export interface SolanaErrorMessages {
  ZeroAddress: string;
  ZeroAmount: string;
  AmountOverflow: string;
  InvalidDeadlines: string;
  InvalidNumOutcomes: string;
  InvalidOutcome: string;
  InvalidStatus: string;
  UnauthorizedCaller: string;
  SelfBetForbidden: string;
  AcceptDeadlinePassed: string;
  BettingClosed: string;
  BettingNotClosed: string;
  PoolNotUnmatched: string;
  MaxStakeExceeded: string;
  CasStakeMismatch: string;
  ResolveDeadlinePassed: string;
  ResolveDeadlineNotReached: string;
  SignatureExpired: string;
  InvalidSignature: string;
  UnsupportedTokenProgram: string;
  InvalidTokenAccount: string;
  UnsupportedTokenTransfer: string;
  AlreadyClaimed: string;
  NothingToClaim: string;
  InvalidPda: string;
  InvalidWitnessList: string;
  WitnessSetAlreadyFrozen: string;
  InvalidThreshold: string;
  EarlyResolveNotAllowed: string;
  InsufficientSignatures: string;
  NotAWitness: string;
  DuplicateSigner: string;
  StakedWitnessForbidden: string;
  UnsupportedOutcomeCount: string;
  InvalidPythConfig: string;
  InvalidPythAccount: string;
  ExpiryNotReached: string;
  TouchChallengeWindowActive: string;
  PythPublishTimeInvalid: string;
  InvalidOptimisticConfig: string;
  ProposalWindowClosed: string;
  ProposalAlreadyExists: string;
  ChallengeWindowActive: string;
  SelfChallengeForbidden: string;
  OptimisticNotFinalized: string;
  OptimisticBondsUnclaimed: string;
  UnsupportedMint: string;
  MarketPayoutsUnclaimed: string;
  InvalidFillLimits: string;
  OrderCapacityExceeded: string;
  BelowMinFill: string;
  FillTooSmall: string;
  OrderAlreadyFilled: string;
  OrderUnmatched: string;
}

export interface SolanaMessages {
  clusters: {
    label: string;
    "mainnet-beta": string;
    devnet: string;
    localnet: string;
  };
  wallet: {
    title: string;
    connect: string;
    connecting: string;
    connected: string;
    disconnect: string;
    account: string;
    noWallet: string;
    cluster: string;
    programId: string;
    splMint: string;
    recipientTokenAccount: string;
    derivedAta: string;
    marketPda: string;
    vaultPda: string;
    vaultAuthPda: string;
    marketSeed: string;
    createdSlot: string;
    clockLabel: string;
    refreshClock: string;
    customOverrideBannerTitle: string;
    customOverrideBannerDescription: string;
    clearOverride: string;
  };
  warnings: {
    unverifiedProgramTitle: string;
    unverifiedProgramDescription: string;
    unverifiedProgramCanonicalLabel: string;
    unverifiedProgramNoCanonical: string;
    unverifiedProgramCheckbox: string;
    unverifiedProgramBadge: string;
    upgradeableProgramTitle: string;
    upgradeableProgramDescription: string;
    upgradeableProgramAuthorityLabel: string;
    upgradeableProgramCheckbox: string;
    upgradeableProgramBadge: string;
    programMissingTitle: string;
    programMissingDescription: string;
    programNonExecutableTitle: string;
    programNonExecutableDescription: string;
    unverifiedPythTitle: string;
    unverifiedPythDescription: string;
    unverifiedPythFeedIdLabel: string;
    unverifiedPythCheckbox: string;
    unverifiedPythBadge: string;
  };
  program: {
    clusterLabel: string;
    programIdLabel: string;
    marketPdaLabel: string;
    vaultPdaLabel: string;
    vaultAuthPdaLabel: string;
    splMintLabel: string;
    createdSlotLabel: string;
    marketSeedLabel: string;
    marketKindLabel: string;
    kindCore: string;
    kindPool: string;
    overrideTitle: string;
    overrideDescription: string;
    overrideProgramIdLabel: string;
    overrideSaveAction: string;
    overrideClearAction: string;
    overrideSourceLabel: string;
    upgradeAuthorityLabel: string;
    immutabilityLabel: string;
    immutableYes: string;
    immutableNo: string;
    notChecked: string;
  };
  tx: {
    loading: string;
    sending: string;
    success: string;
    notConnected: string;
    invalidInput: string;
    invalidPubkey: string;
    invalidAmount: string;
    invalidSeed: string;
    blockhashExpired: string;
  };
  explorer: {
    title: string;
    description: string;
    recentCore: string;
    recentPool: string;
    refreshAction: string;
    empty: string;
    openByPdaTitle: string;
    openByPdaDescription: string;
    openAction: string;
    noProgram: string;
    loadError: string;
  };
  desks: {
    common: {
      connectedAs: string;
      mintLabel: string;
      mintHint: string;
      mintDecimalsLabel: string;
      mintBalanceLabel: string;
      mintLoading: string;
      seedLabel: string;
      seedHint: string;
      randomSeed: string;
      resolverLabel: string;
      termsTitleLabel: string;
      termsTitlePlaceholder: string;
      termsDescriptionLabel: string;
      termsDescriptionPlaceholder: string;
      termsPayloadLabel: string;
      termsHashLabel: string;
      shareLinkLabel: string;
      copyLinkAction: string;
      createAction: string;
      createdSuccess: string;
      timelineInvalid: string;
      mintRequired: string;
      openDetailAction: string;
    };
    core: {
      title: string;
      description: string;
      createTitle: string;
      createDescription: string;
      designatedTakerLabel: string;
      designatedTakerHint: string;
      makerStakeLabel: string;
      takerStakeLabel: string;
      acceptDeadlineLabel: string;
      expiryLabel: string;
      resolveDeadlineLabel: string;
      derivedBetPdaLabel: string;
      derivedVaultPdaLabel: string;
    };
    pool: {
      title: string;
      description: string;
      createTitle: string;
      createDescription: string;
      numOutcomesLabel: string;
      numOutcomesHint: string;
      maxStakePerUserLabel: string;
      maxStakePerUserHint: string;
      gateSignerLabel: string;
      gateSignerHint: string;
      bettingCloseTimeLabel: string;
      expiryLabel: string;
      resolveDeadlineLabel: string;
      outcomesLabel: string;
      outcomePlaceholder: string;
      addOutcome: string;
      removeOutcome: string;
      derivedPoolPdaLabel: string;
      derivedVaultPdaLabel: string;
    };
  };
  coreDetail: {
    title: string;
    statusLabel: string;
    makerLabel: string;
    takerLabel: string;
    makerStakeLabel: string;
    takerStakeLabel: string;
    acceptDeadlineLabel: string;
    expiryLabel: string;
    resolveDeadlineLabel: string;
    finalOutcomeLabel: string;
    resolverLabel: string;
    outcomeLabelsLabel: string;
    status: { Open: string; Locked: string; Cancelled: string; Resolved: string };
    outcomes: { Void: string; MakerWins: string; TakerWins: string };
    acceptTitle: string;
    acceptDescription: string;
    acceptAction: string;
    acceptSuccess: string;
    cancelTitle: string;
    cancelDescription: string;
    cancelAction: string;
    cancelSuccess: string;
    recipientLabel: string;
    recipientHint: string;
    resetDerivedAta: string;
    mutualTitle: string;
    mutualDescription: string;
    mutualOutcomeLabel: string;
    mutualDeadlineLabel: string;
    mutualApproveAction: string;
    mutualApproveHint: string;
    mutualSignAction: string;
    mutualMessageLabel: string;
    mutualTicketLabel: string;
    mutualImportAction: string;
    mutualSubmitAction: string;
    mutualSuccess: string;
    resolveTitle: string;
    resolveDescription: string;
    timeoutVoidTitle: string;
    timeoutVoidDescription: string;
    timeoutVoidAction: string;
    timeoutVoidSuccess: string;
    claimTitle: string;
    claimDescription: string;
    claimAction: string;
    claimSuccess: string;
    termsTitle: string;
    termsDescription: string;
    manualPayloadLabel: string;
    manualPayloadPlaceholder: string;
    clearPayload: string;
    derivedOutcomesLabel: string;
    outcome1Label: string;
    outcome2Label: string;
    externalOutcomesLabel: string;
  };
  poolDetail: {
    title: string;
    statusLabel: string;
    creatorLabel: string;
    numOutcomesLabel: string;
    status: { Open: string; Resolved: string };
    outcomesLabel: string;
    outcomeLabel: string;
    totalPoolLabel: string;
    activeOutcomesLabel: string;
    outcomePoolLabel: string;
    yourStakeLabel: string;
    yourTotalStakeLabel: string;
    oddsTitle: string;
    oddsDescription: string;
    shareLabel: string;
    multiplierLabel: string;
    placeBetTitle: string;
    placeBetDescription: string;
    betAmountLabel: string;
    placeBetAction: string;
    placeBetSuccess: string;
    casLabel: string;
    inviteTitle: string;
    inviteDescription: string;
    inviteBettorLabel: string;
    inviteDeadlineLabel: string;
    inviteSignAction: string;
    inviteSignatureLabel: string;
    inviteTicketLabel: string;
    inviteImportAction: string;
    inviteInvalid: string;
    inviteRequiredNotice: string;
    resolveTitle: string;
    resolveDescription: string;
    voidUnmatchedTitle: string;
    voidUnmatchedDescription: string;
    voidUnmatchedAction: string;
    timeoutVoidTitle: string;
    timeoutVoidDescription: string;
    timeoutVoidAction: string;
    claimTitle: string;
    claimDescription: string;
    claimAction: string;
    claimSuccess: string;
    closePositionTitle: string;
    closePositionDescription: string;
    closePositionAction: string;
    closePositionSuccess: string;
  };
  witness: {
    setBuilderTitle: string;
    setBuilderDescription: string;
    witnessListLabel: string;
    witnessPlaceholder: string;
    addWitness: string;
    removeWitness: string;
    thresholdLabel: string;
    thresholdHint: string;
    allowEarlyResolveLabel: string;
    allowEarlyResolveHint: string;
    forbidStakedWitnessLabel: string;
    forbidStakedWitnessHint: string;
    setSeedLabel: string;
    initAction: string;
    appendAction: string;
    freezeAction: string;
    useSetAction: string;
    frozenLabel: string;
    unfrozenLabel: string;
    witnessesCountLabel: string;
    inlineTitle: string;
    inlineDescription: string;
    setTitle: string;
    setDescription: string;
    witnessSetPdaLabel: string;
    witnessCountLabel: string;
    studioTitle: string;
    studioDescription: string;
    voteOutcomeLabel: string;
    signTicketAction: string;
    signing: string;
    ticketLabel: string;
    importLabel: string;
    importPlaceholder: string;
    importAction: string;
    invalidTicket: string;
    collectedLabel: string;
    missingVotes: string;
    recordAction: string;
    recordSuccess: string;
    resolveAction: string;
    resolveSuccess: string;
    directTitle: string;
    directDescription: string;
    directAction: string;
    directSuccess: string;
    batchingHint: string;
    tallyLabel: string;
    seenVotesLabel: string;
    closeTallyTitle: string;
    closeTallyDescription: string;
    closeTallyAction: string;
    closeTallySuccess: string;
  };
  pyth: {
    title: string;
    description: string;
    feedLabel: string;
    feedPlaceholder: string;
    verifiedFeedBadge: string;
    unverifiedFeedBadge: string;
    targetPriceLabel: string;
    targetPriceHint: string;
    expectedExpoLabel: string;
    maxConfLabel: string;
    maxConfHint: string;
    modeLabel: string;
    maxStalenessLabel: string;
    touchChallengeWindowLabel: string;
    modes: { ExpiryGte: string; ExpiryLte: string; TouchGte: string; TouchLte: string };
    modeDescriptions: { ExpiryGte: string; ExpiryLte: string; TouchGte: string; TouchLte: string };
    priceUpdateAccountLabel: string;
    priceUpdateAccountHint: string;
    inspectAction: string;
    inspecting: string;
    preflightError: string;
    observedPriceLabel: string;
    observedConfLabel: string;
    observedExpoLabel: string;
    publishTimeLabel: string;
    prevPublishTimeLabel: string;
    crossingAnchorValid: string;
    crossingAnchorInvalid: string;
    touchClaimLabel: string;
    touchClaimTrue: string;
    touchClaimFalse: string;
    touchConditionMet: string;
    touchConditionNotMet: string;
    resolveAction: string;
    resolveSuccess: string;
    resolverConfigTitle: string;
  };
  rent: {
    destinationLabel: string;
    destinationHint: string;
    closeTallyAction: string;
    closeTallySuccess: string;
  };
}

export interface TranslationDictionary {
  meta: {
    localeName: string;
    appName: string;
    tagline: string;
  };
  family: {
    label: string;
    evm: string;
    solana: string;
  };
  solana: SolanaMessages;
  nav: {
    home: string;
    core: string;
    pool: string;
    orderDesk: string;
    createBet: string;
    createPool: string;
    joinByLink: string;
    settings: string;
    docs: string;
  };
  common: {
    loading: string;
    connectWallet: string;
    disconnect: string;
    copy: string;
    copied: string;
    close: string;
    cancel: string;
    confirm: string;
    back: string;
    submit: string;
    refresh: string;
    retry: string;
    share: string;
    address: string;
    contractAddress: string;
    amount: string;
    status: string;
    deadline: string;
    expiry: string;
    resolver: string;
    token: string;
    outcome: string;
    outcomes: string;
    winner: string;
    unknown: string;
    optional: string;
    none: string;
    viewOnExplorer: string;
    invalidInput: string;
    notFound: string;
    rpcError: string;
  };
  theme: {
    label: string;
    light: string;
    dark: string;
    system: string;
  };
  wallet: {
    title: string;
    connect: string;
    connecting: string;
    connected: string;
    disconnect: string;
    account: string;
    chain: string;
    switchNetwork: string;
    noWallet: string;
    /** Placeholder: {chain} */
    networkMismatchDescription: string;
    networkMismatchExpected: string;
    networkMismatchConnected: string;
    networkMismatchAction: string;
    unsupportedChain: string;
    unverifiedContractTitle: string;
    unverifiedContractDescription: string;
    unverifiedContractCanonicalLabel: string;
    unverifiedContractNoCanonical: string;
    unverifiedContractCheckbox: string;
    unverifiedContractBadge: string;
    /** Placeholder: {chain} */
    customOverrideBannerDescription: string;
    customOverrideBannerTitle: string;
  };
  resolvers: {
    custom: {
      unverifiedTitle: string;
      /** Placeholder: {address} */
      unverifiedDescription: string;
      confirmCheckbox: string;
      addressLabel: string;
      warningBadge: string;
    };
    socialMultisig: {
      title: string;
      description: string;
      witnessListLabel: string;
      witnessPlaceholder: string;
      addWitness: string;
      removeWitness: string;
      thresholdLabel: string;
      thresholdHint: string;
      allowEarlyResolveLabel: string;
      allowEarlyResolveHint: string;
      forbidStakedWitnessLabel: string;
      forbidStakedWitnessHint: string;
      studioTitle: string;
      studioDescription: string;
      voteOutcomeLabel: string;
      signVoteAction: string;
      signingVote: string;
      signedVote: string;
      unsignedVote: string;
      collectVotesTitle: string;
      /** Placeholders: {collected}, {threshold} */
      votesCollected: string;
      copyVoteTicket: string;
      pasteVoteTicketLabel: string;
      pasteVoteTicketPlaceholder: string;
      importVotes: string;
      invalidVoteTicket: string;
      submitResolutionAction: string;
      /** Placeholder: {remaining} */
      missingVotes: string;
      stakedWitnessExcludedBadge: string;
      /** Placeholder: {signer} */
      stakedWitnessExcludedHint: string;
      stakeCheckErrorNotice: string;
      earlyResolveDisabledNotice: string;
      erc6492WarningTitle: string;
      erc6492WarningDescription: string;
    };
    chainlinkPrice: {
      title: string;
      description: string;
      feedAddressLabel: string;
      feedSymbolLabel: string;
      decimalsLabel: string;
      verifiedFeedBadge: string;
      unverifiedFeedTitle: string;
      unverifiedFeedDescription: string;
      unverifiedFeedBadge: string;
      unverifiedFeedCheckbox: string;
      targetPriceLabel: string;
      maxStalenessLabel: string;
      maxStalenessHint: string;
      touchChallengeWindowLabel: string;
      touchChallengeWindowHint: string;
      modeLabel: string;
      modes: {
        EXPIRY_GTE: string;
        EXPIRY_LTE: string;
        TOUCH_GTE: string;
        TOUCH_LTE: string;
      };
      modeDescriptions: {
        EXPIRY_GTE: string;
        EXPIRY_LTE: string;
        TOUCH_GTE: string;
        TOUCH_LTE: string;
      };
      /** Templates with placeholders: {symbol}, {target} */
      outcomeLabels: {
        EXPIRY_GTE: OutcomeLabelPair;
        EXPIRY_LTE: OutcomeLabelPair;
        TOUCH_GTE: OutcomeLabelPair;
        TOUCH_LTE: OutcomeLabelPair;
      };
      proofHelperTitle: string;
      proofHelperDescription: string;
      isTouchClaimLabel: string;
      touchClaimTrueLabel: string;
      touchClaimFalseLabel: string;
      roundIdLabel: string;
      nextRoundIdLabel: string;
      nextRoundIdHint: string;
      findRoundAction: string;
      searchingRound: string;
      noRoundFound: string;
      /** Placeholders: {count}, {roundId} */
      touchScanTruncated: string;
      /** Placeholders: {roundId}, {answer}, {updatedAt} */
      foundRound: string;
      submitProofAction: string;
      sequencerUptimeNote: string;
      deadlineBuffer: {
        invalid: string;
        zeroBuffer: string;
        tightBuffer: string;
        healthy: string;
      };
    };
    optimisticBond: {
      title: string;
      description: string;
      bondAmount: string;
      challengeWindow: string;
      settlementBuffer: string;
      arbiters: string;
      arbiterPlaceholder: string;
      addArbiter: string;
      removeArbiter: string;
      arbiterThreshold: string;
      allowEarlyPropose: string;
      forbidStakedArbiter: string;
      proposedOutcomeLabel: string;
      proposeAction: string;
      challengeAction: string;
      rulingOutcomeLabel: string;
      arbitrateAction: string;
      refundBothBondsLabel: string;
      claimBondAction: string;
      closeStateAction: string;
      status: {
        NONE: string;
        PROPOSED: string;
        CHALLENGED: string;
        ARBITRATED: string;
        FINALIZED: string;
        DEADLOCKED: string;
      };
      ticketLabel: string;
      copyTicketAction: string;
      ticketExportAction: string;
      ticketImportLabel: string;
      ticketImportPlaceholder: string;
      ticketImportAction: string;
      invalidTicket: string;
      ticketRelayLabel: string;
      relayPublishAction: string;
      relayFetchAction: string;
      ticketRelayPublishAction: string;
      ticketRelayFetchAction: string;
    };
  };
  core: {
    title: string;
    subtitle: string;
    createTitle: string;
    createDescription: string;
    detailTitle: string;
    betIdLabel: string;
    makerLabel: string;
    takerLabel: string;
    designatedTakerLabel: string;
    designatedTakerHint: string;
    openLinkLabel: string;
    makerStakeLabel: string;
    takerStakeLabel: string;
    acceptDeadlineLabel: string;
    expiryLabel: string;
    resolveDeadlineLabel: string;
    createAction: string;
    accept: {
      title: string;
      description: string;
      action: string;
      accepting: string;
      success: string;
      designatedOnlyHint: string;
    };
    cancel: {
      title: string;
      description: string;
      action: string;
      recipientLabel: string;
      recipientHint: string;
      success: string;
    };
    mutualResolve: {
      title: string;
      description: string;
      outcomeLabel: string;
      outcomeVoid: string;
      outcomeMakerWins: string;
      outcomeTakerWins: string;
      deadlineLabel: string;
      signMakerAction: string;
      signTakerAction: string;
      makerSignatureLabel: string;
      takerSignatureLabel: string;
      submitAction: string;
      signing: string;
      success: string;
    };
    resolve: {
      title: string;
      description: string;
      action: string;
      success: string;
    };
    timeoutVoid: {
      title: string;
      description: string;
      action: string;
      success: string;
    };
    claim: {
      title: string;
      description: string;
      action: string;
      recipientLabel: string;
      recipientHint: string;
      payoutLabel: string;
      success: string;
    };
    status: {
      NONE: string;
      OPEN: string;
      LOCKED: string;
      CANCELLED: string;
      RESOLVED: string;
    };
    outcomeLabels: {
      VOID: string;
      MAKER_WINS: string;
      TAKER_WINS: string;
    };
    impliedOdds: {
      makerMultiplierLabel: string;
      takerMultiplierLabel: string;
      makerProbabilityLabel: string;
      takerProbabilityLabel: string;
    };
  };
  pool: {
    title: string;
    subtitle: string;
    createTitle: string;
    createDescription: string;
    detailTitle: string;
    poolIdLabel: string;
    creatorLabel: string;
    numOutcomesLabel: string;
    numOutcomesHint: string;
    maxStakePerUserLabel: string;
    maxStakePerUserHint: string;
    gateSignerLabel: string;
    gateSignerHint: string;
    bettingCloseTimeLabel: string;
    createAction: string;
    oddsBoardTitle: string;
    oddsBoardDescription: string;
    /** Placeholder: {index} */
    outcomeLabel: string;
    totalPoolLabel: string;
    activeOutcomesLabel: string;
    outcomePoolLabel: string;
    shareLabel: string;
    multiplierLabel: string;
    placeBetAction: string;
    betAmountLabel: string;
    projectedPayoutLabel: string;
    projectedMultiplierLabel: string;
    betPlacedSuccess: string;
    inviteRequiredNotice: string;
    inviteStudio: {
      title: string;
      description: string;
      signerLabel: string;
      bettorLabel: string;
      bettorHint: string;
      deadlineLabel: string;
      deadlineHint: string;
      signAction: string;
      signatureLabel: string;
      inviteLinkLabel: string;
      copyInviteLinkAction: string;
      copySignatureAction: string;
    };
    voidUnmatched: {
      title: string;
      description: string;
      action: string;
      success: string;
    };
    resolve: {
      title: string;
      description: string;
      action: string;
      success: string;
    };
    timeoutVoid: {
      title: string;
      description: string;
      action: string;
      success: string;
    };
    claim: {
      title: string;
      description: string;
      action: string;
      recipientLabel: string;
      recipientHint: string;
      payoutLabel: string;
      success: string;
    };
    status: {
      NONE: string;
      OPEN: string;
      RESOLVED: string;
    };
  };
  terms: {
    title: string;
    description: string;
    titleLabel: string;
    titlePlaceholder: string;
    descriptionLabel: string;
    descriptionPlaceholder: string;
    outcomesLabel: string;
    outcomePlaceholder: string;
    addOutcome: string;
    removeOutcome: string;
    previewTitle: string;
    payloadLabel: string;
    hashLabel: string;
    copyPayload: string;
    copyHash: string;
    clearPayload: string;
    verificationStates: {
      verified: string;
      mismatch: string;
      uncommitted: string;
      missingPayload: string;
    };
    verificationDescriptions: {
      verified: string;
      mismatch: string;
      uncommitted: string;
      missingPayload: string;
    };
  };
  portfolio: {
    navLabel: string;
    title: string;
    subtitle: string;
    sourceIndexer: string;
    sourceDirectRpc: string;
    activePositions: string;
    pendingActions: string;
    claimablePayouts: string;
    reclaimableRent: string;
    emptySection: string;
    refreshAction: string;
  };
  v11: {
    termsRecoveredFromCache: string;
    termsRecoveredFromCompanion: string;
    termsRecoveredFromIpfs: string;
    publishTermsAction: string;
    cidLabel: string;
    publishToRelayAction: string;
    fetchFromRelayAction: string;
    /** Placeholder: {count} */
    relaySyncedCount: string;
    useNativeEthLabel: string;
    unwrapWethAction: string;
    useNativeSolLabel: string;
    unwrapWsolLabel: string;
    atomicBatchBadge: string;
    paymasterActiveBadge: string;
    companionUrlLabel: string;
    ipfsGatewayUrlLabel: string;
    paymasterUrlLabel: string;
    hermesUrlLabel: string;
    discoverPythAction: string;
    checkHermesAction: string;
    hermesLatestLabel: string;
    noMatchingOnChainPyth: string;
    preBetMultiplierLabel: string;
    postBetMultiplierLabel: string;
    dilutionImpactLabel: string;
    projectedNetProfitLabel: string;
    noCounterLiquidityWarning: string;
  };
  order: {
    title: string;
    subtitle: string;
    createTitle: string;
    createDescription: string;
    detailTitle: string;
    orderIdLabel: string;
    makerLabel: string;
    tokenLabel: string;
    resolverLabel: string;
    gateSignerLabel: string;
    gateSignerHint: string;
    totalMakerStake: string;
    totalTakerStake: string;
    minFillAmount: string;
    maxFillPerUser: string;
    fillCloseTime: string;
    expiryLabel: string;
    resolveDeadlineLabel: string;
    filledProgress: string;
    filledTakerStake: string;
    matchedMakerStake: string;
    unmatchedMakerStake: string;
    impliedOdds: string;
    fillAmountLabel: string;
    fillAction: string;
    fillSuccess: string;
    cancelAction: string;
    cancelSuccess: string;
    voidUnmatchedAction: string;
    voidUnmatchedSuccess: string;
    withdrawUnmatchedAction: string;
    withdrawUnmatchedSuccess: string;
    claimAction: string;
    claimSuccess: string;
    resolveTitle: string;
    resolveAction: string;
    resolveSuccess: string;
    timeoutVoidAction: string;
    timeoutVoidSuccess: string;
    inviteTitle: string;
    inviteDescription: string;
    inviteFillerLabel: string;
    inviteDeadlineLabel: string;
    inviteSignAction: string;
    inviteSignatureLabel: string;
    inviteTicketLabel: string;
    inviteImportAction: string;
    inviteInvalid: string;
    inviteRequiredNotice: string;
    zeroDustNote: string;
    status: {
      NONE: string;
      OPEN: string;
      CANCELLED: string;
      RESOLVED: string;
    };
  };
  nativeRouter: {
    title: string;
    description: string;
    ethDepositLabel: string;
    ethDepositHint: string;
    ethUnwrapLabel: string;
    ethUnwrapHint: string;
    permitDepositLabel: string;
    permitDepositHint: string;
    permitFallbackNote: string;
    smartWalletFallbackNote: string;
    invalidPermitAmountNote: string;
    directEthForbiddenNote: string;
    oneTxBadge: string;
  };
  rentReclaim: {
    title: string;
    description: string;
    closeBet: string;
    closePool: string;
    closeOrder: string;
    closeOrderFill: string;
    closeOptimisticState: string;
    tombstonedBadge: string;
    estimatedSolRecoverable: string;
    action: string;
    success: string;
  };
  liveSync: {
    label: string;
    live: string;
    reconnecting: string;
    polling: string;
    pollingFallback: string;
    disabled: string;
  };
  challengeAlert: {
    optimisticTitle: string;
    /** Placeholder: {remaining} */
    optimisticDescription: string;
    touchTitle: string;
    /** Placeholder: {remaining} */
    touchDescription: string;
    urgentBadge: string;
    action: string;
    expired: string;
  };
  socialShare: {
    title: string;
    copyPreviewLink: string;
    copied: string;
    ogCardPreview: string;
    privacyNote: string;
  };
  mobileWallets: {
    title: string;
    hint: string;
    openInMetaMask: string;
    openInCoinbaseWallet: string;
    openInRainbow: string;
    openInPhantom: string;
    openInSolflare: string;
  };
  /**
   * UI v2 chrome. The lifecycle labels intentionally differ from the on-chain
   * status names so a static progress rail never matches an exact status query.
   */
  uiV2: {
    step1Title: string;
    step1Hint: string;
    step2Title: string;
    step2Hint: string;
    step3Title: string;
    step3Hint: string;
    livePreviewTitle: string;
    livePreviewSubtitle: string;
    preset1h: string;
    preset24h: string;
    preset7d: string;
    quickFill25: string;
    quickFill50: string;
    quickFillMax: string;
    betSlipTitle: string;
    settlementSlipTitle: string;
    selectOutcomeLabel: string;
    impliedProbability: string;
    payoutMultiplier: string;
    totalPotLabel: string;
    escrowedLiquidityLabel: string;
    fillProgressLabel: string;
    lifecycleCreated: string;
    lifecycleOpen: string;
    lifecycleLocked: string;
    lifecycleResolved: string;
    technicalProvenanceTitle: string;
    heroBadge: string;
    heroTitle: string;
    primaryNavLabel: string;
    chainTimeLabel: string;
    quickJumpTitle: string;
    allMarketsTab: string;
    /** Placeholder: {count} */
    poolOutcomesCount: string;
    /** Placeholder: {count} */
    moreOutcomesCount: string;
    oracleProtectedBadge: string;
    oracleConditionLabel: string;
    awaitingTermsFallback: string;
    noStakesYet: string;
    /** Placeholder: {remaining} */
    closesIn: string;
    /** Placeholder: {remaining} */
    expiresIn: string;
    closedLabel: string;
    kpiActiveCount: string;
    kpiPendingCount: string;
    kpiClaimableCount: string;
    kpiRentReclaimable: string;
  };
  txToast: {
    regionLabel: string;
    pending: string;
    bundlePending: string;
    success: string;
    failed: string;
    unconfirmed: string;
    viewOnExplorer: string;
    dismiss: string;
    userRejected: string;
  };
  /** Installable PWA shell: update, install, iOS hint, and offline banners. */
  pwa: {
    updateAvailable: string;
    updateAction: string;
    installTitle: string;
    installDescription: string;
    installAction: string;
    iosHintTitle: string;
    iosHintBody: string;
    offlineTitle: string;
    offlineDescription: string;
    dismiss: string;
  };
  /** Per-market Web Push toggle (NotifyBell) backed by the Companion. */
  push: {
    enable: string;
    enabled: string;
    enableAria: string;
    disableAria: string;
    working: string;
    enabledNotice: string;
    disabledNotice: string;
    unsupported: string;
    iosInstallFirst: string;
    permissionDenied: string;
    companionDisabled: string;
    noCompanion: string;
    noServiceWorker: string;
    failed: string;
  };
  shareKit: {
    share: string;
    shareText: string;
    showQr: string;
    qrLabel: string;
    qrHint: string;
  };
  mobileBar: {
    openSlip: string;
    openActions: string;
  };
  smartWallet: {
    connectHint: string;
    undeployedTitle: string;
    undeployedBody: string;
  };
  actionCenter: {
    label: string;
    triggerLabel: string;
    title: string;
    empty: string;
    loading: string;
    loadError: string;
    openPortfolio: string;
    categories: {
      claim: string;
      invite: string;
      vote: string;
      resolve: string;
      timeoutVoid: string;
    };
  };
  creationTemplates: {
    heading: string;
    hint: string;
    advancedTitle: string;
    advancedAccessHint: string;
    advancedSeedHint: string;
    advancedOracleHint: string;
    items: {
      priceAbove: {
        label: string;
        title: string;
        description: string;
        outcome1: string;
        outcome2: string;
      };
      priceBelow: {
        label: string;
        title: string;
        description: string;
        outcome1: string;
        outcome2: string;
      };
      sportsMatch: {
        label: string;
        title: string;
        description: string;
        outcomeHome: string;
        outcomeDraw: string;
        outcomeAway: string;
      };
      customYesNo: {
        label: string;
        title: string;
        description: string;
        outcomeYes: string;
        outcomeNo: string;
      };
    };
  };
  uxMetrics: {
    title: string;
    privacyBadge: string;
    privacyDescription: string;
    creationLabel: string;
    /** Placeholders: {completed}, {started} */
    creationDetail: string;
    /** Placeholder: {duration} */
    medianDuration: string;
    conversionLabel: string;
    /** Placeholders: {actions}, {landings} */
    conversionDetail: string;
    errorsLabel: string;
    /** Placeholders: {blocked}, {decoded} */
    errorsDetail: string;
    noErrorsYet: string;
    claimLatencyLabel: string;
    /** Placeholder: {samples} */
    claimLatencyDetail: string;
    /** Placeholders: {confirmed}, {failed} */
    txSettlementSummary: string;
    noData: string;
    exportAction: string;
    exportedNotice: string;
    copiedNotice: string;
    resetAction: string;
    resetNotice: string;
  };
  emptyState: {
    noMarketsTitle: string;
    /** Placeholder: {network} */
    noMarketsTitleWithNetwork: string;
    noMarketsDescription: string;
    createFirstAction: string;
    networkSwitchHintEvm: string;
    networkSwitchHintSolana: string;
    filteredTitle: string;
    /** Placeholder: {filter} */
    filteredDescription: string;
    clearFiltersAction: string;
    rpcOfflineTitle: string;
    rpcOfflineHint: string;
    openSettingsAction: string;
  };
  roleBanner: {
    resolutionToolsSummary: string;
    badges: {
      claimableWinner: string;
      claimableRefund: string;
      witnessDue: string;
      invitedTaker: string;
      openChallenger: string;
      makerWaiting: string;
      lockedParticipant: string;
      resolvableNow: string;
      timeoutVoidable: string;
      spectator: string;
    };
    messages: {
      claimableWinner: string;
      /** Placeholder: {payout} */
      claimableWinnerWithAmount: string;
      claimableRefund: string;
      /** Placeholder: {payout} */
      claimableRefundWithAmount: string;
      witnessDue: string;
      invitedTaker: string;
      /** Placeholders: {stake}, {payout} */
      invitedTakerWithAmounts: string;
      openChallenger: string;
      /** Placeholders: {stake}, {payout} */
      openChallengerCoreWithAmounts: string;
      openChallengerPool: string;
      openChallengerOrder: string;
      makerWaitingCore: string;
      makerWaitingOrder: string;
      lockedParticipant: string;
      resolvableNow: string;
      timeoutVoidable: string;
      spectator: string;
      spectatorResolved: string;
      spectatorCancelled: string;
    };
    jumps: {
      slip: string;
      claim: string;
      resolve: string;
      share: string;
      timeout: string;
    };
  };
  outcomeReceipt: {
    heading: string;
    ifYouWin: string;
    ifVoidOrTimeout: string;
    /** Placeholder: {profit} */
    netProfitInline: string;
    /** Placeholder: {total} */
    totalInline: string;
    /** Placeholder: {refund} */
    fullRefundInline: string;
    volatileSettlementDisclaimer: string;
    poolIrreversibleNote: string;
    coreLockNote: string;
    orderLockNote: string;
  };
  txSteps: {
    heading: string;
    /** Placeholders: {step}, {total} */
    stepCounter: string;
    /** Placeholder: {token} */
    approveTokenTitle: string;
    approveTokenDetail: string;
    /** Placeholder: {token} */
    signPermitTitle: string;
    signPermitDetail: string;
    wrapEthTitle: string;
    wrapEthDetail: string;
    wrapSolTitle: string;
    wrapSolDetail: string;
    confirmStakeDetail: string;
    confirmStakeAtomicDetail: string;
    reasons: {
      connectWallet: string;
      /** Placeholder: {network} */
      wrongNetwork: string;
      securityAckRequired: string;
      enterValidAmount: string;
      /** Placeholder: {shortfall} */
      insufficientBalanceShortfall: string;
      deadlinePassed: string;
      makerCannotTake: string;
      designatedTakerOnly: string;
      inviteRequired: string;
      alreadyClaimed: string;
      nothingToClaim: string;
      invalidRecipient: string;
      loadingMetadata: string;
      orderFullyFilled: string;
    };
  };
  nextSteps: {
    liveBadge: string;
    title: string;
    description: string;
    copyLinkAction: string;
    showQrAction: string;
    enableAlertsAction: string;
    dismissAction: string;
  };
  createHub: {
    navLabel: string;
    title: string;
    subtitle: string;
    switcherLabel: string;
    core: {
      title: string;
      shortLabel: string;
      badge: string;
      description: string;
      bullet1: string;
      bullet2: string;
      bullet3: string;
      cta: string;
    };
    pool: {
      title: string;
      shortLabel: string;
      badge: string;
      description: string;
      bullet1: string;
      bullet2: string;
      bullet3: string;
      cta: string;
    };
    order: {
      title: string;
      shortLabel: string;
      badge: string;
      description: string;
      bullet1: string;
      bullet2: string;
      bullet3: string;
      cta: string;
    };
    resolverLabels: {
      friendsVote: string;
      frozenVoterGroup: string;
      autoPriceFeed: string;
      optimisticProposal: string;
    };
  };
  deadlineBuilder: {
    heading: string;
    hint: string;
    closeWindowLabel: string;
    expiryWindowLabel: string;
    disputeBufferLabel: string;
    /** Placeholder: {span} */
    closesIn: string;
    /** Placeholder: {span} */
    expiresIn: string;
    /** Placeholder: {span} */
    disputeBuffer: string;
    unset: string;
    orderWarning: string;
  };
  addressBook: {
    title: string;
    description: string;
    nicknameLabel: string;
    nicknamePlaceholder: string;
    addressLabel: string;
    evmAddressPlaceholder: string;
    solanaAddressPlaceholder: string;
    addAction: string;
    updateAction: string;
    editAction: string;
    removeAction: string;
    saveAction: string;
    empty: string;
    savedFriendsLabel: string;
    resolveNameAction: string;
    resolvingName: string;
    nameNotFound: string;
    invalidAddress: string;
    invalidNickname: string;
    exportAction: string;
    importAction: string;
    importPlaceholder: string;
    /** Placeholder: {count} */
    importedCount: string;
    invalidImport: string;
  };
  errors: ErrorMessages;
}
