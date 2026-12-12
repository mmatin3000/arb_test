// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {ArbExecutor} from "../src/ArbExecutor.sol";

/// @notice Deploys ArbExecutor and whitelists routers.
/// @dev Nothing is deployed by a third party and nothing is compiled server-side:
///      the bytecode comes from this repo, built by your own forge.
///
///  PowerShell:
///    $env:AAVE_POOL="0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2"
///    $env:ROUTERS="0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D,0xd9e1cE17f2641f24aE83637ab66a2cca9C378B9F"
///    forge script script/Deploy.s.sol:Deploy --rpc-url $env:RPC_URL --private-key $env:PRIVATE_KEY --broadcast
contract Deploy is Script {
    function run() external returns (ArbExecutor executor) {
        address aavePool = vm.envAddress("AAVE_POOL");
        address[] memory routers = _parseRouters(vm.envString("ROUTERS"));

        vm.startBroadcast();
        executor = new ArbExecutor(aavePool);
        for (uint256 i; i < routers.length; ++i) {
            executor.setRouter(routers[i], true);
        }
        vm.stopBroadcast();

        console.log("ArbExecutor deployed at", address(executor));
        console.log("owner (deployer)        ", executor.owner());
        console.log("aave pool               ", aavePool);
        for (uint256 i; i < routers.length; ++i) {
            console.log("router whitelisted      ", routers[i]);
        }
    }

    /// @dev "0xabc,0xdef" -> [0xabc, 0xdef]
    function _parseRouters(string memory csv) internal pure returns (address[] memory routers) {
        bytes memory raw = bytes(csv);
        if (raw.length == 0) revert("ROUTERS is empty");

        uint256 count = 1;
        for (uint256 i; i < raw.length; ++i) {
            if (raw[i] == ",") ++count;
        }

        routers = new address[](count);
        uint256 start;
        uint256 index;
        for (uint256 i; i <= raw.length; ++i) {
            if (i == raw.length || raw[i] == ",") {
                bytes memory slice = new bytes(i - start);
                for (uint256 j; j < slice.length; ++j) {
                    slice[j] = raw[start + j];
                }
                routers[index++] = _parseAddress(string(slice));
                start = i + 1;
            }
        }
    }

    function _parseAddress(string memory s) internal pure returns (address) {
        bytes memory b = bytes(s);
        if (b.length != 42 || b[0] != bytes1(0x30) || b[1] != bytes1(0x78)) revert("bad address in ROUTERS");

        uint160 value;
        for (uint256 i = 2; i < 42; ++i) {
            value = value * 16 + uint160(_hexNibble(b[i]));
        }
        return address(value);
    }

    function _hexNibble(bytes1 c) internal pure returns (uint8) {
        uint8 v = uint8(c);
        if (v >= 48 && v <= 57) return v - 48; // 0-9
        if (v >= 65 && v <= 70) return v - 55; // A-F
        if (v >= 97 && v <= 102) return v - 87; // a-f
        revert("bad hex digit");
    }
}
