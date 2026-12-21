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
}

export interface TranslationDictionary {
  meta: {
    localeName: string;
    appName: string;
    tagline: string;
  };
  nav: {
    home: string;
    core: string;
    pool: string;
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
  errors: ErrorMessages;
}
