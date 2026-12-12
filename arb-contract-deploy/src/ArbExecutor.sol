// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title ArbExecutor
/// @notice Atomic (single-transaction) DEX arbitrage executor.
///
/// @dev Security model, in order of importance:
///      1. No delegatecall, no `call` to caller-supplied calldata, no upgradeability.
///      2. Every swap target (router, vault or pool) must be whitelisted first.
///      3. Profit is *measured* (`balance - owed`), never claimed, and the whole
///         transaction reverts if it does not clear `minProfit`. A losing route
///         therefore costs gas only - principal can never be drained by a bad quote.
///      4. Approvals are exact and consumed by the swap, so no residual allowance
///         is left behind for a venue to exploit later.
///      5. `executeOperation` only accepts the configured Aave pool and only accepts
///         loans this contract itself initiated.
contract ArbExecutor {
    /*//////////////////////////////////////////////////////////////
                                 TYPES
    //////////////////////////////////////////////////////////////*/

    enum Kind {
        V2, // UniswapV2-style router
        V3, // UniswapV3 SwapRouter exactInputSingle (deadline inside params)
        BALANCER, // Balancer V2 Vault `swap` (SingleSwap)
        CURVE, // Curve pool `exchange` / `exchange_underlying`
        V3_02, // UniswapV3 SwapRouter02 exactInputSingle (no deadline in params)
        AERO // Aerodrome/Solidly router (single Route struct)
    }

    struct Hop {
        Kind kind;
        address target; // router | SwapRouter | Balancer Vault | Curve pool
        address tokenIn;
        address tokenOut;
        uint24 fee; // V3 pool fee tier (ignored by other kinds)
        uint256 minOut; // per-hop floor
        bytes extra; // BALANCER: abi.encode(bytes32 poolId); CURVE: abi.encode(int128 i, int128 j, bool underlying); AERO: abi.encode(bool stable, address factory)
    }

    struct Plan {
        address base; // asset borrowed from Aave and repaid at the end
        uint256 amount; // flash loan size
        uint256 minProfit; // absolute minimum, in base-token units
        uint256 deadline;
        Hop[] hops;
    }

    /*//////////////////////////////////////////////////////////////
                                STORAGE
    //////////////////////////////////////////////////////////////*/

    address public immutable owner;
    address public immutable aavePool;

    bool public paused;
    uint256 private _entered = 1;

    mapping(address => bool) public isRouter;

    /*//////////////////////////////////////////////////////////////
                                 EVENTS
    //////////////////////////////////////////////////////////////*/

    event RouterSet(address indexed router, bool allowed);
    event PausedSet(bool paused);
    event ArbExecuted(address indexed base, uint256 borrowed, uint256 premium, uint256 profit, uint256 hopCount);
    event Swept(address indexed token, address indexed to, uint256 amount);

    /*//////////////////////////////////////////////////////////////
                                 ERRORS
    //////////////////////////////////////////////////////////////*/

    error NotOwner();
    error NotAavePool();
    error NotSelfInitiated();
    error Reentrancy();
    error IsPaused();
    error Expired();
    error RouterNotAllowed(address target);
    error EmptyRoute();
    error RouteMismatch();
    error AmountMismatch();
    error ZeroAddress();
    error ZeroAmount();
    error BadExtraData(uint256 length);
    error InsufficientOut(uint256 got, uint256 want);
    error TransferFailed();
    error ApproveFailed();
    error InsufficientProfit(uint256 profit, uint256 minProfit);
    error DirtyBalance(address token, uint256 actual, uint256 expected);
    error UnsupportedHopKind(uint8 kind);

    /*//////////////////////////////////////////////////////////////
                               MODIFIERS
    //////////////////////////////////////////////////////////////*/

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_entered != 1) revert Reentrancy();
        _entered = 2;
        _;
        _entered = 1;
    }

    /*//////////////////////////////////////////////////////////////
                              CONSTRUCTION
    //////////////////////////////////////////////////////////////*/

    /// @param aavePool_ Aave V3 Pool used as the flash-loan source.
    constructor(address aavePool_) {
        if (aavePool_ == address(0)) revert ZeroAddress();
        owner = msg.sender;
        aavePool = aavePool_;
    }

    /*//////////////////////////////////////////////////////////////
                            OWNER CONTROLS
    //////////////////////////////////////////////////////////////*/

    /// @notice Allow or revoke a swap target: a router, the Balancer Vault, or a Curve pool.
    function setRouter(address router, bool allowed) external onlyOwner {
        if (router == address(0)) revert ZeroAddress();
        isRouter[router] = allowed;
        emit RouterSet(router, allowed);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    /// @notice Recover tokens that were sent here by mistake.
    function sweep(address token) external nonReentrant onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (bal == 0) revert ZeroAmount();
        _safeTransfer(token, owner, bal);
        emit Swept(token, owner, bal);
    }

    /// @notice Recover ETH (swap refunds, mistaken transfers).
    function sweepETH() external nonReentrant onlyOwner {
        uint256 bal = address(this).balance;
        if (bal == 0) revert ZeroAmount();
        (bool ok,) = owner.call{value: bal}("");
        if (!ok) revert TransferFailed();
        emit Swept(address(0), owner, bal);
    }

    /*//////////////////////////////////////////////////////////////
                                EXECUTION
    //////////////////////////////////////////////////////////////*/

    /// @notice Borrow `plan.amount` of `plan.base`, run the route, repay, keep the profit.
    /// @dev Reverts unless the measured profit is at least `plan.minProfit`.
    function execute(Plan calldata plan) external nonReentrant onlyOwner {
        if (paused) revert IsPaused();
        if (plan.amount == 0) revert ZeroAmount();
        if (block.timestamp > plan.deadline) revert Expired();
        if (plan.hops.length == 0) revert EmptyRoute();

        uint256 last = plan.hops.length - 1;
        if (plan.hops[0].tokenIn != plan.base) revert RouteMismatch();
        if (plan.hops[last].tokenOut != plan.base) revert RouteMismatch();

        IAavePool(aavePool).flashLoanSimple(address(this), plan.base, plan.amount, abi.encode(plan), 0);
    }

    /// @notice Aave callback. Runs the route, repays the loan plus premium and forwards profit.
    function executeOperation(
        address asset,
        uint256 amount,
        uint256 premium,
        address initiator,
        bytes calldata params
    ) external returns (bool) {
        if (msg.sender != aavePool) revert NotAavePool();
        if (initiator != address(this)) revert NotSelfInitiated();

        Plan memory plan = abi.decode(params, (Plan));
        if (plan.base != asset) revert RouteMismatch();
        if (plan.amount != amount) revert AmountMismatch();

        uint256 preBaseBalance = _runRoute(plan);

        uint256 owed = amount + premium;
        uint256 balance = IERC20(asset).balanceOf(address(this));

        // Profit is measured against the loan AND against any balance that predated it, so
        // stray dust can neither be reported as earnings nor be at risk in a losing route.
        uint256 claimable = balance > preBaseBalance ? balance - preBaseBalance : 0;
        if (claimable <= owed) revert InsufficientProfit(0, plan.minProfit);

        uint256 profit = claimable - owed;
        if (profit < plan.minProfit) revert InsufficientProfit(profit, plan.minProfit);

        // Exact repayment approval; Aave pulls `owed` immediately afterwards.
        _safeApprove(asset, aavePool, owed);
        _safeTransfer(asset, owner, profit);

        emit ArbExecuted(asset, amount, premium, profit, plan.hops.length);
        return true;
    }

    /*//////////////////////////////////////////////////////////////
                                INTERNALS
    //////////////////////////////////////////////////////////////*/

    /// @dev Runs the plan hop by hop.
    ///      Only the borrowed amount is ever spent: a stray balance of the base token stays where
    ///      it is and is excluded from profit, instead of being swapped at a `minOut` priced for
    ///      a smaller amount, or blocking execution outright (which anyone could trigger by
    ///      sending 1 wei here). `sweep` still recovers that dust.
    ///      Returns the base balance that was already here before the loan, so the caller can
    ///      subtract it from the measured profit.
    function _runRoute(Plan memory plan) internal returns (uint256 preBaseBalance) {
        uint256 n = plan.hops.length;
        if (n == 0) revert EmptyRoute();

        // Aave just delivered the loan, so pre-existing balance = what we hold minus the loan.
        uint256 held = IERC20(plan.base).balanceOf(address(this));
        if (held < plan.amount) revert AmountMismatch();
        preBaseBalance = held - plan.amount;

        // Validate the whole chain before the first swap: every hop must consume exactly what
        // the previous hop produced, and every intermediate token must start empty.
        for (uint256 i; i < n; ++i) {
            Hop memory hop = plan.hops[i];

            if (!isRouter[hop.target]) revert RouterNotAllowed(hop.target);
            if (hop.tokenIn == address(0) || hop.tokenOut == address(0)) revert ZeroAddress();

            if (i == 0) {
                if (hop.tokenIn != plan.base) revert RouteMismatch();
            } else {
                if (plan.hops[i - 1].tokenOut != hop.tokenIn) revert RouteMismatch();
                if (hop.tokenIn != plan.base) {
                    uint256 dust = IERC20(hop.tokenIn).balanceOf(address(this));
                    if (dust != 0) revert DirtyBalance(hop.tokenIn, dust, 0);
                }
            }
        }
        if (plan.hops[n - 1].tokenOut != plan.base) revert RouteMismatch();

        for (uint256 i; i < n; ++i) {
            Hop memory hop = plan.hops[i];

            // Hop 0 spends exactly the loan. Later hops spend exactly what the previous hop
            // produced: their tokenIn started empty (checked above), so the whole balance is
            // this route's output. Stray base balance is therefore never touched.
            uint256 amountIn = i == 0 ? plan.amount : IERC20(hop.tokenIn).balanceOf(address(this));
            if (amountIn == 0) revert ZeroAmount();

            _safeApprove(hop.tokenIn, hop.target, amountIn);

            if (hop.kind == Kind.V2) {
                _swapV2(hop, amountIn, plan.deadline);
            } else if (hop.kind == Kind.V3) {
                _swapV3(hop, amountIn, plan.deadline);
            } else if (hop.kind == Kind.BALANCER) {
                _swapBalancer(hop, amountIn, plan.deadline);
            } else if (hop.kind == Kind.CURVE) {
                _swapCurve(hop, amountIn);
            } else if (hop.kind == Kind.V3_02) {
                _swapV3_02(hop, amountIn);
            } else if (hop.kind == Kind.AERO) {
                _swapAerodrome(hop, amountIn, plan.deadline);
            } else {
                // Fail closed: a new Kind must be wired here explicitly, never fall through.
                revert UnsupportedHopKind(uint8(hop.kind));
            }
        }
    }

    function _swapV2(Hop memory hop, uint256 amountIn, uint256 deadline) internal {
        address[] memory path = new address[](2);
        path[0] = hop.tokenIn;
        path[1] = hop.tokenOut;
        IV2Router(hop.target).swapExactTokensForTokens(amountIn, hop.minOut, path, address(this), deadline);
    }

    function _swapV3(Hop memory hop, uint256 amountIn, uint256 deadline) internal {
        IV3Router(hop.target).exactInputSingle(
            IV3Router.ExactInputSingleParams({
                tokenIn: hop.tokenIn,
                tokenOut: hop.tokenOut,
                fee: hop.fee,
                recipient: address(this),
                deadline: deadline,
                amountIn: amountIn,
                amountOutMinimum: hop.minOut,
                sqrtPriceLimitX96: 0
            })
        );
    }

    /// @dev SwapRouter02 dropped `deadline` from the params struct; the plan deadline still gates.
    function _swapV3_02(Hop memory hop, uint256 amountIn) internal {
        IV3Router02(hop.target).exactInputSingle(
            IV3Router02.ExactInputSingleParams({
                tokenIn: hop.tokenIn,
                tokenOut: hop.tokenOut,
                fee: hop.fee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: hop.minOut,
                sqrtPriceLimitX96: 0
            })
        );
    }

    /// @dev Aerodrome / Solidly-style routers take a Route[] instead of an address path.
    function _swapAerodrome(Hop memory hop, uint256 amountIn, uint256 deadline) internal {
        if (hop.extra.length != 64) revert BadExtraData(hop.extra.length); // bool stable, address factory
        (bool stable, address factory) = abi.decode(hop.extra, (bool, address));

        IAeroRouter.Route[] memory routes = new IAeroRouter.Route[](1);
        routes[0] = IAeroRouter.Route({
            from: hop.tokenIn,
            to: hop.tokenOut,
            stable: stable,
            factory: factory
        });

        IAeroRouter(hop.target).swapExactTokensForTokens(amountIn, hop.minOut, routes, address(this), deadline);
    }

    /// @dev Balancer V2 Vault pulls from `sender` and pays `recipient`; both are this contract,
    ///      so funds never leave the executor mid-route.
    function _swapBalancer(Hop memory hop, uint256 amountIn, uint256 deadline) internal {
        if (hop.extra.length != 32) revert BadExtraData(hop.extra.length);
        bytes32 poolId = abi.decode(hop.extra, (bytes32));

        IBalancerVault.SingleSwap memory single = IBalancerVault.SingleSwap({
            poolId: poolId,
            kind: IBalancerVault.SwapKind.GIVEN_IN,
            assetIn: hop.tokenIn,
            assetOut: hop.tokenOut,
            amount: amountIn,
            userData: ""
        });

        IBalancerVault.FundManagement memory funds = IBalancerVault.FundManagement({
            sender: address(this),
            fromInternalBalance: false,
            recipient: payable(address(this)),
            toInternalBalance: false
        });

        uint256 out = IBalancerVault(hop.target).swap(single, funds, hop.minOut, deadline);
        if (out < hop.minOut) revert InsufficientOut(out, hop.minOut);
    }

    /// @dev Supports the classic `int128` Curve pool interface (most pools). Pools that use
    ///      uint256 indices are a different ABI and must be wrapped, not whitelisted here.
    ///      Classic pools return nothing from `exchange()`, so no return value is decoded;
    ///      `min_dy` is enforced inside the pool and the profit gate protects the rest.
    function _swapCurve(Hop memory hop, uint256 amountIn) internal {
        if (hop.extra.length != 96) revert BadExtraData(hop.extra.length); // int128,int128,bool
        (int128 i, int128 j, bool underlying) = abi.decode(hop.extra, (int128, int128, bool));

        if (underlying) {
            ICurvePool(hop.target).exchange_underlying(i, j, amountIn, hop.minOut);
        } else {
            ICurvePool(hop.target).exchange(i, j, amountIn, hop.minOut);
        }
    }

    /// @dev USDT-style tokens reject a non-zero -> non-zero approve, so clear first.
    ///      They also return no data from approve(), so the return value is decoded only
    ///      when the token actually sent one — a plain `bool` decode reverts on empty data.
    function _safeApprove(address token, address spender, uint256 amount) internal {
        uint256 current = IERC20(token).allowance(address(this), spender);
        if (current != 0) _approveCall(token, spender, 0);
        if (amount != 0) _approveCall(token, spender, amount);
    }

    function _approveCall(address token, address spender, uint256 amount) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.approve.selector, spender, amount)
        );
        if (!ok) revert ApproveFailed();
        if (data.length != 0 && !abi.decode(data, (bool))) revert ApproveFailed();
    }

    function _safeTransfer(address token, address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20.transfer.selector, to, amount)
        );
        if (!ok) revert TransferFailed();
        if (data.length != 0 && !abi.decode(data, (bool))) revert TransferFailed();
    }

    receive() external payable {}
}

/*//////////////////////////////////////////////////////////////
                             INTERFACES
//////////////////////////////////////////////////////////////*/

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
}

interface IAavePool {
    function flashLoanSimple(
        address receiverAddress,
        address asset,
        uint256 amount,
        bytes calldata params,
        uint16 referralCode
    ) external;
}

interface IV2Router {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

interface IV3Router {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IBalancerVault {
    enum SwapKind {
        GIVEN_IN,
        GIVEN_OUT
    }

    struct SingleSwap {
        bytes32 poolId;
        SwapKind kind;
        address assetIn;
        address assetOut;
        uint256 amount;
        bytes userData;
    }

    struct FundManagement {
        address sender;
        bool fromInternalBalance;
        address payable recipient;
        bool toInternalBalance;
    }

    function swap(
        SingleSwap memory singleSwap,
        FundManagement memory funds,
        uint256 limit,
        uint256 deadline
    ) external payable returns (uint256 amountCalculated);
}

interface ICurvePool {
    // No return value on purpose: classic Curve pools return nothing from exchange(),
    // and declaring uint256 here makes Solidity revert while decoding empty returndata.
    function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) external;
    function exchange_underlying(int128 i, int128 j, uint256 dx, uint256 min_dy) external;
}

interface IV3Router02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IAeroRouter {
    struct Route {
        address from;
        address to;
        bool stable;
        address factory;
    }

    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        Route[] calldata routes,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}
