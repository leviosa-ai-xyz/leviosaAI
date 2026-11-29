// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Owned} from "../policy/Owned.sol";
import {PolicyRegistry} from "../policy/PolicyRegistry.sol";

interface IWETH {
    function withdraw(uint256 amount) external;
}

/// @title LeviosaLaunchRouter
/// @notice The single contract a wallet batch calls to trade on any GIWA
///         launchpad. It takes the platform fee in the same transaction as the
///         trade.
///
/// @dev Why one router rather than calling each launchpad directly: bonding
///      curves are per-token contracts, so there are thousands of them and they
///      cannot sit on `PolicyRegistry`'s static allowlist. The delegate allowlists
///      this router alone, and the router carries the launchpad checks.
///
///      Calldata is built off-chain, so a signed batch can carry anything here.
///      The router forwards it and then checks the result on the caller's own
///      balance. Five things make that safe:
///        1. A venue is either on the owner's static list or vouched for by a
///           registered launchpad factory, checked here on-chain per token.
///        2. Only functions on the owner's list are forwarded. A DEX router can
///           also pull, sweep and unwrap to any address, and none of that is
///           listed.
///        3. A listed function that names a recipient must name the caller or,
///           for proceeds, this contract. Nothing can be paid to a third party.
///        4. A sale only ever pulls from the caller, so one user's allowance can
///           never be spent by another, and tokens the policy registry lists are
///           refused, so a protected asset never comes through here.
///        5. The router holds nothing between transactions. Balances and
///           allowances are cleared before each call returns.
///
///      What this cannot do is price a launch token. A sale signed with a floor
///      of zero fills at whatever the pool it names will pay, so the floor is the
///      caller's own protection and the wallet has to show it from the calldata.
///
///      Adding a launchpad is `setVenue` or `setCurveFactory`, its `setVenueFn`
///      entries, and an off-chain adapter, with no redeploy.
///
/// @custom:security Reviewed with an AI model, not audited by a firm. Testnet only.
contract LeviosaLaunchRouter is Owned, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @notice What the caller is buying, and from whom.
    /// @param venue Contract the ETH goes to: a curve, or a DEX router.
    /// @param curveFactory Launchpad factory vouching for `venue`, or zero when
    ///        `venue` is on the static list.
    /// @param token The token being bought.
    /// @param minTokensOut Floor on what lands in the caller's wallet. Measured
    ///        there, so a transfer tax that survives the venue's own check fails.
    /// @param maxFeeBps Highest fee the caller agreed to. Signed with the batch,
    ///        so a fee raised after signing reverts rather than applying.
    /// @param deadline Unix seconds.
    /// @param data The call to `venue`.
    struct BuyOrder {
        address venue;
        address curveFactory;
        address token;
        uint256 minTokensOut;
        uint16 maxFeeBps;
        uint256 deadline;
        bytes data;
    }

    /// @param amount Tokens to pull from the caller.
    /// @param minEthOut Floor on the ETH the caller keeps after the fee.
    struct SellOrder {
        address venue;
        address curveFactory;
        address token;
        uint256 amount;
        uint256 minEthOut;
        uint16 maxFeeBps;
        uint256 deadline;
        bytes data;
    }

    uint16 public constant BPS = 10_000;
    /// @notice Hard ceiling, so a compromised owner key cannot turn the fee into a drain.
    uint16 public constant MAX_FEE_BPS = 300;
    /// @notice {VenueFn.recipientWord} of a function that pays its caller.
    uint8 public constant NO_RECIPIENT = type(uint8).max;

    /// @dev A DEX router's batching call. Its contents are checked one by one.
    bytes4 private constant MULTICALL = bytes4(keccak256("multicall(bytes[])"));

    /// @notice Read to refuse the tokens it lists.
    PolicyRegistry public immutable POLICY;
    /// @notice DEX routers pay a sale in this. It is unwrapped here, so the fee
    ///         and the floor see ETH on every venue.
    IWETH public immutable WETH;

    address public treasury;
    uint16 public buyFeeBps;
    uint16 public sellFeeBps;

    /// @notice How a launchpad factory names the venue for one of its tokens:
    ///         `selector(token)` is called and the address is read from return
    ///         word `word`. Word 0 suits `curveOf(token) returns (address)`; a
    ///         view returning a struct names its venue at a later word.
    struct Voucher {
        bytes4 selector;
        uint8 word;
    }

    /// @notice A function the router may forward to a venue.
    /// @param allowed Whether it may be called at all.
    /// @param recipientWord Which argument names who gets paid, counted in head
    ///        words from zero, or {NO_RECIPIENT} when the function pays its caller.
    struct VenueFn {
        bool allowed;
        uint8 recipientWord;
    }

    /// @notice Contracts with a fixed address that may receive a forwarded call.
    mapping(address venue => bool allowed) public venues;
    /// @notice Launchpad factories that vouch for per-token venues.
    mapping(address factory => Voucher voucher) public curveFactories;
    /// @notice What may be called, per fixed venue or per vouching factory.
    mapping(address venue => mapping(bytes4 selector => VenueFn fn)) public venueFns;

    event Bought(
        address indexed account,
        address indexed token,
        address indexed venue,
        uint256 ethIn,
        uint256 fee,
        uint256 tokensOut
    );
    event Sold(
        address indexed account,
        address indexed token,
        address indexed venue,
        uint256 tokensIn,
        uint256 ethOut,
        uint256 fee
    );
    /// @notice A fee paid alongside a direct trade, on a venue that cannot go through the router.
    event FeePaid(address indexed account, address indexed token, uint256 fee);
    event TreasuryUpdated(address indexed treasury);
    event FeesUpdated(uint16 buyFeeBps, uint16 sellFeeBps);
    event VenueUpdated(address indexed venue, bool allowed);
    event CurveFactoryUpdated(address indexed factory, bytes4 selector, uint8 word);
    event VenueFnUpdated(address indexed venue, bytes4 indexed selector, bool allowed, uint8 recipientWord);

    error ZeroAddress();
    error ZeroAmount();
    error FeeTooHigh(uint16 feeBps);
    error FeeAboveAgreed(uint16 feeBps, uint16 maxFeeBps);
    error Expired(uint256 deadline);
    error VenueNotAllowed(address venue);
    error CurveNotVouched(address factory, address token, address venue);
    error VenueFnNotAllowed(address venue, bytes4 selector);
    error RecipientNotAllowed(bytes4 selector, uint256 recipient);
    error ProtectedToken(address token);
    error InsufficientTokensOut(uint256 received, uint256 minTokensOut);
    error InsufficientEthOut(uint256 received, uint256 minEthOut);
    error VenueCallFailed(bytes reason);
    error EthTransferFailed(address to);
    error UnexpectedEth();

    constructor(
        address owner_,
        address treasury_,
        uint16 buyFeeBps_,
        uint16 sellFeeBps_,
        PolicyRegistry policy,
        address weth
    ) Owned(owner_) {
        if (address(policy) == address(0) || weth == address(0)) revert ZeroAddress();
        POLICY = policy;
        WETH = IWETH(weth);
        _setTreasury(treasury_);
        _setFees(buyFeeBps_, sellFeeBps_);
    }

    /// @dev Venues pay out here: curve refunds, sale proceeds, unwrapped WETH.
    ///      Open only while a trade runs. ETH that arrived between trades would
    ///      be counted as the next trader's refund.
    receive() external payable {
        if (!_reentrancyGuardEntered()) revert UnexpectedEth();
    }

    // --- trading -----------------------------------------------------------

    /// @notice Buys `order.token` with `msg.value`, less the platform fee.
    /// @dev The fee is taken on the whole order, so a wallet pays exactly what it
    ///      signed. It is never rebated: nothing here can tell a real refund from
    ///      ETH sent in to look like one. Whatever a venue sends back goes to the
    ///      caller, and the fee stays.
    /// @return tokensOut What arrived in the caller's wallet.
    /// @return fee What the treasury received.
    function buy(BuyOrder calldata order) external payable nonReentrant returns (uint256 tokensOut, uint256 fee) {
        if (msg.value == 0) revert ZeroAmount();
        _check(order.venue, order.curveFactory, order.token, order.deadline, buyFeeBps, order.maxFeeBps);
        _checkVenueCall(order.venue, order.curveFactory, order.data, msg.sender);

        fee = _feeOn(msg.value, buyFeeBps);
        uint256 balanceBefore = IERC20(order.token).balanceOf(msg.sender);
        // Only what this trade adds is the buyer's. A venue that trades many
        // tokens can pay out one other than `order.token`, and whatever such a
        // trade left here belongs to nobody who calls next.
        uint256 heldBefore = IERC20(order.token).balanceOf(address(this));
        uint256 ethBefore = address(this).balance - msg.value;

        _callVenue(order.venue, msg.value - fee, order.data);

        // Curves pay the caller of `buy`, which is this contract; DEX routers
        // take a recipient and pay the wallet directly.
        uint256 held = IERC20(order.token).balanceOf(address(this)) - heldBefore;
        if (held != 0) IERC20(order.token).safeTransfer(msg.sender, held);

        // Everything this trade left above the fee is a refund. `fee` was never forwarded.
        uint256 refund = address(this).balance - ethBefore - fee;
        if (refund != 0) _send(msg.sender, refund);
        if (fee != 0) _send(treasury, fee);

        tokensOut = IERC20(order.token).balanceOf(msg.sender) - balanceBefore;
        if (tokensOut < order.minTokensOut) revert InsufficientTokensOut(tokensOut, order.minTokensOut);

        // Capped, because ETH forced in by a selfdestruct can exceed the order.
        emit Bought(msg.sender, order.token, order.venue, refund >= msg.value ? 0 : msg.value - refund, fee, tokensOut);
    }

    /// @notice Sells `order.amount` of the caller's tokens for ETH.
    /// @dev Requires an allowance from the caller to this contract. The venue's
    ///      allowance lasts only for this call.
    /// @return ethOut What the caller received after the fee.
    /// @return fee What the treasury received.
    function sell(SellOrder calldata order) external nonReentrant returns (uint256 ethOut, uint256 fee) {
        if (order.amount == 0) revert ZeroAmount();
        _check(order.venue, order.curveFactory, order.token, order.deadline, sellFeeBps, order.maxFeeBps);
        // Proceeds must land here: the fee and the floor are measured on them.
        _checkVenueCall(order.venue, order.curveFactory, order.data, address(this));

        // Read once: the venue runs in between, and the rate checked is the rate charged.
        uint16 feeBps = sellFeeBps;
        // As in `buy`, only what this trade moves counts.
        IERC20 token = IERC20(order.token);
        uint256 tokensBefore = token.balanceOf(address(this));
        uint256 wrappedBefore = IERC20(address(WETH)).balanceOf(address(this));
        uint256 ethBefore = address(this).balance;

        token.safeTransferFrom(msg.sender, address(this), order.amount);
        uint256 received = token.balanceOf(address(this)) - tokensBefore;

        token.forceApprove(order.venue, received);
        _callVenue(order.venue, 0, order.data);
        token.forceApprove(order.venue, 0);

        uint256 wrapped = IERC20(address(WETH)).balanceOf(address(this)) - wrappedBefore;
        if (wrapped != 0) WETH.withdraw(wrapped);

        // A venue that took less than it was offered leaves the rest here.
        uint256 unsold = token.balanceOf(address(this)) - tokensBefore;
        if (unsold != 0) token.safeTransfer(msg.sender, unsold);

        uint256 proceeds = address(this).balance - ethBefore;
        fee = _feeOn(proceeds, feeBps);
        ethOut = proceeds - fee;
        if (ethOut < order.minEthOut) revert InsufficientEthOut(ethOut, order.minEthOut);

        if (fee != 0) _send(treasury, fee);
        _send(msg.sender, ethOut);

        // A token whose balance grew during the sale reports nothing sold.
        emit Sold(msg.sender, order.token, order.venue, received > unsold ? received - unsold : 0, ethOut, fee);
    }

    /// @notice Pays the platform fee for a trade the wallet makes directly.
    /// @dev For venues that cannot route through a contract: Notus tokens refuse
    ///      third-party transfers until graduation, so bought tokens would strand
    ///      here. The wallet's batch carries this call and the trade together, so
    ///      they land or revert as one. Nothing ties the amount to the trade: a
    ///      wallet signing its own batch can trade such a venue without it, as a
    ///      raw key can trade any venue.
    function payFee(address token) external payable nonReentrant {
        if (msg.value == 0) revert ZeroAmount();
        _send(treasury, msg.value);
        emit FeePaid(msg.sender, token, msg.value);
    }

    // --- views -------------------------------------------------------------

    /// @notice Splits a gross ETH amount into the buy fee and what reaches the venue.
    function quoteBuyFee(uint256 ethIn) external view returns (uint256 fee, uint256 net) {
        fee = _feeOn(ethIn, buyFeeBps);
        net = ethIn - fee;
    }

    /// @notice True when `venue` may receive a forwarded call for `token`.
    function isVenue(address venue, address curveFactory, address token) external view returns (bool) {
        if (curveFactory == address(0)) return venues[venue];
        return _isVouched(curveFactory, token, venue);
    }

    // --- owner -------------------------------------------------------------

    function setTreasury(address treasury_) external onlyOwner {
        _setTreasury(treasury_);
    }

    function setFees(uint16 buyFeeBps_, uint16 sellFeeBps_) external onlyOwner {
        _setFees(buyFeeBps_, sellFeeBps_);
    }

    function setVenue(address venue, bool allowed) external onlyOwner {
        if (venue == address(0)) revert ZeroAddress();
        venues[venue] = allowed;
        emit VenueUpdated(venue, allowed);
    }

    /// @param selector The factory's view taking a token address. Zero removes
    ///        the factory.
    /// @param word Index of the 32-byte return word holding the venue address.
    function setCurveFactory(address factory, bytes4 selector, uint8 word) external onlyOwner {
        if (factory == address(0)) revert ZeroAddress();
        curveFactories[factory] = Voucher({selector: selector, word: word});
        emit CurveFactoryUpdated(factory, selector, word);
    }

    /// @param venue A fixed venue, or the factory vouching for per-token venues.
    /// @param selector The function. `multicall(bytes[])` admits the call itself:
    ///        each call inside it is then checked against this same table.
    /// @param recipientWord See {VenueFn.recipientWord}.
    function setVenueFn(address venue, bytes4 selector, bool allowed, uint8 recipientWord) external onlyOwner {
        if (venue == address(0)) revert ZeroAddress();
        venueFns[venue][selector] = VenueFn({allowed: allowed, recipientWord: recipientWord});
        emit VenueFnUpdated(venue, selector, allowed, recipientWord);
    }

    // --- internals ---------------------------------------------------------

    function _check(
        address venue,
        address curveFactory,
        address token,
        uint256 deadline,
        uint16 feeBps,
        uint16 maxFeeBps
    ) private view {
        if (token == address(0)) revert ZeroAddress();
        if (POLICY.allowedTarget(token)) revert ProtectedToken(token);
        if (block.timestamp > deadline) revert Expired(deadline);
        if (feeBps > maxFeeBps) revert FeeAboveAgreed(feeBps, maxFeeBps);
        if (curveFactory == address(0)) {
            if (!venues[venue]) revert VenueNotAllowed(venue);
        } else if (!_isVouched(curveFactory, token, venue)) {
            revert CurveNotVouched(curveFactory, token, venue);
        }
    }

    /// @dev Asks the factory which venue belongs to `token`. A contract that
    ///      merely claims to be a curve gets no answer from a real factory. The
    ///      whole word is compared, so dirty upper bits never match.
    function _isVouched(address factory, address token, address venue) private view returns (bool) {
        Voucher memory voucher = curveFactories[factory];
        if (voucher.selector == bytes4(0) || venue == address(0)) return false;
        (bool ok, bytes memory ret) = factory.staticcall(abi.encodeWithSelector(voucher.selector, token));
        uint256 offset = uint256(voucher.word) * 32;
        if (!ok || ret.length < offset + 32) return false;
        return _word(ret, offset) == uint256(uint160(venue));
    }

    /// @param payee Who may be named as a recipient, besides this contract.
    function _checkVenueCall(address venue, address curveFactory, bytes calldata data, address payee) private view {
        address listed = curveFactory == address(0) ? venue : curveFactory;
        if (data.length < 4 || bytes4(data) != MULTICALL) return _checkVenueFn(listed, data, payee);

        if (!venueFns[listed][MULTICALL].allowed) revert VenueFnNotAllowed(listed, MULTICALL);
        bytes[] memory calls = abi.decode(data[4:], (bytes[]));
        for (uint256 i; i < calls.length; ++i) {
            _checkVenueFn(listed, calls[i], payee);
        }
    }

    /// @dev Two functions stay out whatever the table says. A multicall inside a
    ///      multicall would hide what it carries, and `transferFrom` called from
    ///      here would spend an allowance another wallet left on this router.
    ///      The whole recipient word is compared, so dirty upper bits never match.
    function _checkVenueFn(address listed, bytes memory data, address payee) private view {
        if (data.length < 4) revert VenueFnNotAllowed(listed, bytes4(0));
        bytes4 selector = bytes4(data);
        VenueFn memory fn = venueFns[listed][selector];
        if (!fn.allowed || selector == MULTICALL || selector == IERC20.transferFrom.selector) {
            revert VenueFnNotAllowed(listed, selector);
        }
        if (fn.recipientWord == NO_RECIPIENT) return;

        uint256 offset = 4 + uint256(fn.recipientWord) * 32;
        if (data.length < offset + 32) revert VenueFnNotAllowed(listed, selector);
        uint256 recipient = _word(data, offset);
        if (recipient != uint256(uint160(address(this))) && recipient != uint256(uint160(payee))) {
            revert RecipientNotAllowed(selector, recipient);
        }
    }

    /// @dev The 32-byte word at `offset` into `data`. Callers bound `offset + 32 <= data.length`.
    function _word(bytes memory data, uint256 offset) private pure returns (uint256 w) {
        assembly {
            w := mload(add(add(data, 0x20), offset))
        }
    }

    function _callVenue(address venue, uint256 value, bytes calldata data) private {
        (bool ok, bytes memory reason) = venue.call{value: value}(data);
        if (!ok) revert VenueCallFailed(reason);
    }

    function _send(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert EthTransferFailed(to);
    }

    function _feeOn(uint256 amount, uint16 feeBps) private pure returns (uint256) {
        return (amount * feeBps) / BPS;
    }

    function _setTreasury(address treasury_) private {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasuryUpdated(treasury_);
    }

    function _setFees(uint16 buyFeeBps_, uint16 sellFeeBps_) private {
        if (buyFeeBps_ > MAX_FEE_BPS) revert FeeTooHigh(buyFeeBps_);
        if (sellFeeBps_ > MAX_FEE_BPS) revert FeeTooHigh(sellFeeBps_);
        buyFeeBps = buyFeeBps_;
        sellFeeBps = sellFeeBps_;
        emit FeesUpdated(buyFeeBps_, sellFeeBps_);
    }
}
