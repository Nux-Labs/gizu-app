//! Immutable release configuration. This never accepts bridge or registry-supplied
//! executable policy. Qualified releases fill the build artifact once per route,
//! while ordinary vault addresses and share decimals stay in the signed registry.
use crate::SignerError;
use alloy_primitives::U256;
use serde::Deserialize;
#[cfg(test)]
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    version: u32,
    policies: Vec<Policy>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Policy {
    execution_policy_id: String,
    chain_id: u64,
    family: String,
    actions: Vec<String>,
    withdrawal_reserve_atoms: String,
    runtime: Runtime,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Runtime {
    token: String,
    token_decimals: u32,
    router: String,
    gas_symbol: String,
    gas_decimals: u32,
    gas_contracts: Vec<String>,
    factory: Option<String>,
    factory_contains_selector: Option<String>,
    contract_hashes: BTreeMap<String, String>,
    allowed_vault_runtime_hashes: Vec<String>,
    guarded_gas: GuardedGas,
    private_return_fee_route: String,
    private_payout_fee_bps: u32,
    private_payout_asset: PayoutAsset,
    existing_native_gas_only: bool,
    gas_payout: Option<GasPayout>,
    base_sponsor: Option<BaseSponsor>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GuardedGas {
    approval_gas: u64,
    vault_gas: u64,
    zero_reset: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PayoutAsset {
    asset_id: String,
    symbol: String,
    fee_route: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GasPayout {
    slot_gas_input_usdc_atoms: String,
    gas_asset: GasAsset,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GasAsset {
    chain_id: u64,
    address: String,
    asset_id: String,
    symbol: String,
    fee_route: String,
    decimals: u32,
    kind: String,
    delivery: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BaseSponsor {
    token_hash: String,
    entry_point_hash: String,
    implementation_hash: String,
    paymaster_hash: String,
    maximum_fee_atoms: String,
}
fn require(value: bool) -> Result<(), SignerError> {
    if value {
        Ok(())
    } else {
        Err(SignerError::InvalidInput)
    }
}
fn hex(value: &str, bytes: usize) -> bool {
    value.len() == 2 + bytes * 2
        && value.starts_with("0x")
        && value[2..]
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn hash(value: &str) -> bool {
    hex(value, 32)
        && value[2..].bytes().any(|c| c != b'0')
        && value != "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
}
fn address(value: &str) -> bool {
    hex(value, 20) && value[2..].bytes().any(|c| c != b'0')
}
fn positive(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 78
        && !value.starts_with('0')
        && value.bytes().all(|c| c.is_ascii_digit())
        && U256::from_str_radix(value, 10).is_ok()
}
fn asset_id(value: &str) -> bool {
    (value.starts_with("nep141:") || value.starts_with("nep245:"))
        && (8..=256).contains(&value.len())
        && value.bytes().all(|c| c.is_ascii_graphic())
}
fn identity(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
}
fn symbol(value: &str) -> bool {
    (1..=12).contains(&value.len()) && value.bytes().all(|c| c.is_ascii_alphanumeric())
}
fn validate(raw: &str) -> Result<String, SignerError> {
    require(raw.len() <= 131072)?;
    let manifest: Manifest = serde_json::from_str(raw).map_err(|_| SignerError::InvalidInput)?;
    require(manifest.version == 1 && manifest.policies.len() <= 128)?;
    let mut keys = HashSet::new();
    for p in &manifest.policies {
        let r = &p.runtime;
        let actions = p.actions.iter().map(String::as_str).collect::<HashSet<_>>();
        require(
            identity(&p.execution_policy_id)
                && [1, 143, 4663, 8453, 42161, 43114].contains(&p.chain_id)
                && ["erc4626", "morpho-v1", "morpho-v2"].contains(&p.family.as_str())
                && keys.insert((
                    p.chain_id,
                    p.family.as_str(),
                    p.execution_policy_id.as_str(),
                ))
                && p.actions.len() == 6
                && actions
                    == HashSet::from([
                        "deposit",
                        "withdraw",
                        "redeem",
                        "private-payout",
                        "private-return",
                        "gas-bootstrap",
                    ])
                && positive(&p.withdrawal_reserve_atoms),
        )?;
        require(
            address(&r.token)
                && address(&r.router)
                && r.token != r.router
                && r.token_decimals <= 36
                && symbol(&r.gas_symbol)
                && r.gas_decimals <= 36
                && !r.existing_native_gas_only
                && r.contract_hashes.len() <= 16
                && r.contract_hashes.iter().all(|(a, h)| address(a) && hash(h))
                && r.contract_hashes.contains_key(&r.token)
                && r.contract_hashes.contains_key(&r.router)
                && r.gas_contracts.len() <= 8
                && r.gas_contracts.iter().collect::<HashSet<_>>().len() == r.gas_contracts.len()
                && r.gas_contracts
                    .iter()
                    .all(|a| r.contract_hashes.contains_key(a))
                && r.allowed_vault_runtime_hashes.len() <= 64
                && r.allowed_vault_runtime_hashes.iter().all(|h| hash(h))
                && (1..=1000000).contains(&r.guarded_gas.approval_gas)
                && (1..=10000000).contains(&r.guarded_gas.vault_gas)
                && r.private_payout_fee_bps <= 100
                && ["USDC", "USDT", "USDG"].contains(&r.private_payout_asset.symbol.as_str())
                && asset_id(&r.private_payout_asset.asset_id)
                && identity(&r.private_return_fee_route)
                && identity(&r.private_payout_asset.fee_route),
        )?;
        // Both reset conventions are implemented; they do not enable arbitrary calls.
        let _zero_reset = r.guarded_gas.zero_reset;
        match (&r.factory, &r.factory_contains_selector) {
            (Some(factory), Some(selector)) => require(
                address(factory) && r.contract_hashes.contains_key(factory) && hex(selector, 4),
            )?,
            (None, None) => require(p.family == "erc4626")?,
            _ => return Err(SignerError::InvalidInput),
        }
        if let Some(gas) = &r.gas_payout {
            let g = &gas.gas_asset;
            require(
                positive(&gas.slot_gas_input_usdc_atoms)
                    && g.chain_id == p.chain_id
                    && asset_id(&g.asset_id)
                    && symbol(&g.symbol)
                    && g.fee_route == format!("gasReserve{}", p.chain_id)
                    && g.decimals <= 36
                    && ((g.kind == "native"
                        && g.delivery == "direct-native"
                        && g.address == "0x0000000000000000000000000000000000000000"
                        && g.decimals == 18)
                        || (g.kind == "erc20"
                            && g.delivery == "erc20-transfer"
                            && address(&g.address))),
            )?;
        }
        match (&r.base_sponsor, p.chain_id) {
            (Some(base), 8453) => {
                let usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
                require(
                    r.gas_symbol == "USDC"
                        && r.gas_decimals == 6
                        && positive(&base.maximum_fee_atoms),
                )?;
                for (a, h) in [
                    (usdc, &base.token_hash),
                    (
                        "0x4337084d9e255ff0702461cf8895ce9e3b5ff108",
                        &base.entry_point_hash,
                    ),
                    (
                        "0xe6cae83bde06e4c305530e199d7217f42808555b",
                        &base.implementation_hash,
                    ),
                    (
                        "0x888888888888ec68a58ab8094cc1ad20ba3d2402",
                        &base.paymaster_hash,
                    ),
                ] {
                    require(
                        hash(h)
                            && r.contract_hashes.get(a) == Some(h)
                            && r.gas_contracts.iter().any(|g| g == a),
                    )?;
                }
                if r.token != usdc {
                    let gas = r.gas_payout.as_ref().ok_or(SignerError::InvalidInput)?;
                    require(
                        gas.gas_asset.kind == "erc20"
                            && gas.gas_asset.address == usdc
                            && gas.gas_asset.symbol == "USDC"
                            && gas.gas_asset.decimals == 6,
                    )?;
                } else {
                    require(r.token_decimals == 6)?;
                }
            }
            (None, 8453) | (Some(_), _) => return Err(SignerError::InvalidInput),
            (None, _) => {
                let gas = r.gas_payout.as_ref().ok_or(SignerError::InvalidInput)?;
                require(
                    gas.gas_asset.kind == "native"
                        && gas.gas_asset.symbol == r.gas_symbol
                        && gas.gas_asset.decimals == r.gas_decimals
                        && r.gas_contracts.is_empty(),
                )?;
            }
        }
    }
    let value: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| SignerError::InvalidInput)?;
    serde_json::to_string(&value).map_err(|_| SignerError::InvalidInput)
}

#[uniffi::export]
pub fn earn_execution_policies() -> Result<String, SignerError> {
    validate(include_str!("../config/earn-execution-policies.json"))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn row(chain: u64) -> Value {
        let token = "0x1111111111111111111111111111111111111111";
        let router = "0x2222222222222222222222222222222222222222";
        let hash = format!("0x{}", "a".repeat(64));
        json!({"executionPolicyId":format!("guarded-{chain}-usdc"),"chainId":chain,"family":"erc4626",
        "actions":["deposit","withdraw","redeem","private-payout","private-return","gas-bootstrap"],
        "withdrawalReserveAtoms":"100000","runtime":{
            "token":token,"tokenDecimals":6,"router":router,"gasSymbol":"ETH","gasDecimals":18,
            "gasContracts":[],"contractHashes":{(token):hash,(router):hash},"allowedVaultRuntimeHashes":[],
            "guardedGas":{"approvalGas":100000,"vaultGas":1000000,"zeroReset":false},
            "privateReturnFeeRoute":"returnUsdc","privatePayoutFeeBps":100,
            "privatePayoutAsset":{"assetId":"nep141:usdc.omft.near","symbol":"USDC","feeRoute":"payoutEthereum"},
            "existingNativeGasOnly":false,
            "gasPayout":{"slotGasInputUsdcAtoms":"100000","gasAsset":{"chainId":chain,"kind":"native","delivery":"direct-native",
                "address":"0x0000000000000000000000000000000000000000","assetId":"nep141:eth.omft.near","symbol":"ETH","decimals":18,
                "feeRoute":format!("gasReserve{chain}")}}
        }})
    }
    #[test]
    fn build_default_stays_disabled_and_valid_route_needs_no_vault_address() {
        assert_eq!(
            earn_execution_policies().unwrap(),
            r#"{"policies":[],"version":1}"#
        );
        let original = json!({"version":1,"policies":[row(1)]});
        assert_eq!(
            serde_json::from_str::<Value>(&validate(&original.to_string()).unwrap()).unwrap(),
            original
        );
    }
    #[test]
    fn six_chains_and_families_use_one_configuration_and_base_can_pay_in_another_asset() {
        let mut rows = Vec::new();
        for chain in [1, 143, 4663, 8453, 42161, 43114] {
            for family in ["erc4626", "morpho-v1", "morpho-v2"] {
                let mut p = row(chain);
                p["family"] = json!(family);
                if family != "erc4626" {
                    let factory = "0x3333333333333333333333333333333333333333";
                    p["runtime"]["factory"] = json!(factory);
                    p["runtime"]["factoryContainsSelector"] = json!("0x12345678");
                    p["runtime"]["contractHashes"][factory] =
                        json!(format!("0x{}", "b".repeat(64)));
                }
                if chain == 8453 {
                    let h = format!("0x{}", "c".repeat(64));
                    let contracts = [
                        "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                        "0x4337084d9e255ff0702461cf8895ce9e3b5ff108",
                        "0xe6cae83bde06e4c305530e199d7217f42808555b",
                        "0x888888888888ec68a58ab8094cc1ad20ba3d2402",
                    ];
                    p["runtime"]["gasContracts"] = json!(contracts);
                    for c in contracts {
                        p["runtime"]["contractHashes"][c] = json!(h);
                    }
                    p["runtime"]["baseSponsor"] = json!({"tokenHash":h,"entryPointHash":h,"implementationHash":h,"paymasterHash":h,"maximumFeeAtoms":"100000"});
                    p["runtime"]["gasSymbol"] = json!("USDC");
                    p["runtime"]["gasDecimals"] = json!(6);
                    p["runtime"]["gasPayout"]["gasAsset"] = json!({"chainId":8453,"address":contracts[0],"assetId":"nep141:base-usdc.omft.near",
                        "symbol":"USDC","decimals":6,"kind":"erc20","delivery":"erc20-transfer","feeRoute":"gasReserve8453"});
                }
                rows.push(p);
            }
        }
        assert!(validate(&json!({"version":1,"policies":rows}).to_string()).is_ok());
    }

    #[test]
    fn missing_gas_forged_hash_duplicates_and_unknown_fields_are_rejected() {
        let mut bad = Vec::new();
        let a = row(1);
        let mut b = a.clone();
        b["runtime"].as_object_mut().unwrap().remove("gasPayout");
        bad.push(b);
        let mut b = a.clone();
        b["runtime"]["existingNativeGasOnly"] = json!(true);
        bad.push(b);
        let mut b = a.clone();
        b["runtime"]["contractHashes"]["0x1111111111111111111111111111111111111111"] =
            json!(format!("0x{}", "0".repeat(64)));
        bad.push(b);
        let mut b = a.clone();
        b["runtime"]["arbitraryExecutor"] = json!("dynamic");
        bad.push(b);
        let mut b = a.clone();
        b["runtime"]["privatePayoutFeeBps"] = json!(101);
        bad.push(b);
        let mut b = a.clone();
        b["runtime"]["gasPayout"]["gasAsset"]["chainId"] = json!(143);
        bad.push(b);
        let mut b = a.clone();
        b["actions"] = json!(["deposit"]);
        bad.push(b);
        let mut b = a.clone();
        b["family"] = json!("morpho-v2");
        bad.push(b);
        let mut b = a.clone();
        b["chainId"] = json!(8453);
        bad.push(b);
        for b in bad {
            assert!(validate(&json!({"version":1,"policies":[b]}).to_string()).is_err());
        }
        assert!(validate(&json!({"version":1,"policies":[a.clone(),a]}).to_string()).is_err());
    }
}
