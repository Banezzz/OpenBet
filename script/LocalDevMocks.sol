// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {AggregatorV3Interface} from "../src/interfaces/AggregatorV3Interface.sol";

/// @notice Minimal WETH9 implementation for local Anvil playgrounds.
contract LocalDevWETH9 is ERC20 {
    event Deposit(address indexed dst, uint256 wad);
    event Withdrawal(address indexed src, uint256 wad);

    constructor() ERC20("Wrapped Ether", "WETH") {}

    receive() external payable {
        deposit();
    }

    function deposit() public payable {
        _mint(msg.sender, msg.value);
        emit Deposit(msg.sender, msg.value);
    }

    function withdraw(uint256 wad) public {
        _burn(msg.sender, wad);
        (bool ok,) = msg.sender.call{value: wad}("");
        require(ok, "ETH transfer failed");
        emit Withdrawal(msg.sender, wad);
    }
}

/// @notice Mintable ERC20 with configurable decimals and EIP-2612 permit for local Anvil playgrounds.
contract LocalDevERC20 is ERC20 {
    bytes32 public constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    bytes32 private constant EIP712_DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    uint8 private immutable _tokenDecimals;
    bytes32 private immutable _nameHash;
    uint256 private immutable _cachedChainId;
    bytes32 private immutable _cachedDomainSeparator;
    mapping(address => uint256) private _nonces;

    constructor(string memory name_, string memory symbol_, uint8 decimals_) ERC20(name_, symbol_) {
        _tokenDecimals = decimals_;
        _nameHash = keccak256(bytes(name_));
        _cachedChainId = block.chainid;
        _cachedDomainSeparator = _computeDomainSeparator();
    }

    function decimals() public view override returns (uint8) {
        return _tokenDecimals;
    }

    function version() external pure returns (string memory) {
        return "2";
    }

    function nonces(address owner) external view returns (uint256) {
        return _nonces[owner];
    }

    function DOMAIN_SEPARATOR() external view returns (bytes32) {
        return _domainSeparator();
    }

    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
    {
        require(block.timestamp <= deadline, "PERMIT_DEADLINE_EXPIRED");
        uint256 nonce = _nonces[owner];
        _nonces[owner] = nonce + 1;

        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, nonce, deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", _domainSeparator(), structHash));
        address signer = ECDSA.recover(digest, v, r, s);
        require(signer != address(0) && signer == owner, "INVALID_SIGNER");

        _approve(owner, spender, value);
    }

    /// @notice Open mint so any local Anvil account can fund test wallets from the UI or cast.
    function mint(address to, uint256 amount) public {
        _mint(to, amount);
    }

    function _domainSeparator() private view returns (bytes32) {
        if (block.chainid == _cachedChainId) return _cachedDomainSeparator;
        return _computeDomainSeparator();
    }

    function _computeDomainSeparator() private view returns (bytes32) {
        return
            keccak256(
                abi.encode(EIP712_DOMAIN_TYPEHASH, _nameHash, keccak256(bytes("2")), block.chainid, address(this))
            );
    }
}

/// @notice Programmable Chainlink AggregatorV3 price feed for local Anvil testing.
contract LocalDevAggregatorV3 is AggregatorV3Interface {
    struct RoundData {
        int256 answer;
        uint256 startedAt;
        uint256 updatedAt;
        uint80 answeredInRound;
    }

    error NoRoundData(uint80 roundId);

    string private _description;
    uint8 private immutable _decimals;
    uint80 private _latestRoundId;
    mapping(uint80 => RoundData) private _rounds;
    mapping(uint80 => bool) private _roundExists;

    constructor(string memory description_, uint8 decimals_, int256 initialAnswer) {
        _description = description_;
        _decimals = decimals_;

        uint80 initialRoundId = (uint80(1) << 64) | 1;
        _storeRound(initialRoundId, initialAnswer, block.timestamp);
        _latestRoundId = initialRoundId;
    }

    function decimals() external view override returns (uint8) {
        return _decimals;
    }

    function description() external view override returns (string memory) {
        return _description;
    }

    function version() external pure override returns (uint256) {
        return 4;
    }

    function getRoundData(uint80 roundId) external view override returns (uint80, int256, uint256, uint256, uint80) {
        if (!_roundExists[roundId]) revert NoRoundData(roundId);
        RoundData storage round = _rounds[roundId];
        return (roundId, round.answer, round.startedAt, round.updatedAt, round.answeredInRound);
    }

    function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
        uint80 roundId = _latestRoundId;
        if (!_roundExists[roundId]) revert NoRoundData(roundId);
        RoundData storage round = _rounds[roundId];
        return (roundId, round.answer, round.startedAt, round.updatedAt, round.answeredInRound);
    }

    /// @notice Appends a new round with `answer` and the current block timestamp as `updatedAt`.
    function pushRound(int256 answer) external returns (uint80 roundId) {
        uint80 latest = _latestRoundId;
        if (latest == 0) {
            roundId = (uint80(1) << 64) | 1;
        } else if (uint64(latest) == type(uint64).max) {
            roundId = (uint80(uint256(latest >> 64) + 1) << 64) | 1;
        } else {
            roundId = latest + 1;
        }

        _storeRound(roundId, answer, block.timestamp);
        _latestRoundId = roundId;
    }

    /// @notice Writes an explicit round and advances the latest pointer when `roundId` is not older.
    function setRound(uint80 roundId, int256 answer, uint256 updatedAt) external {
        _storeRound(roundId, answer, updatedAt);
        if (roundId >= _latestRoundId) {
            _latestRoundId = roundId;
        }
    }

    function _storeRound(uint80 roundId, int256 answer, uint256 updatedAt) private {
        _rounds[roundId] =
            RoundData({answer: answer, startedAt: updatedAt, updatedAt: updatedAt, answeredInRound: roundId});
        _roundExists[roundId] = true;
    }
}
