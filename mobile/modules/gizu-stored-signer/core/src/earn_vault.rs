pub(crate) const CHAIN_IDS: [u64; 6] = [1, 143, 4663, 8453, 42161, 43114];

use crate::SignerError;
use alloy_primitives::{hex, keccak256};
use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    time::{SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, SignerError>;

fn check(valid: bool) -> Result<()> {
    if valid {
        Ok(())
    } else {
        Err(SignerError::InvalidInput)
    }
}

macro_rules! record {
    ($name:ident { $($field:ident: $ty:ty),* $(,)? }) => {
        #[derive(Debug, Deserialize, Serialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct $name { $($field: $ty),* }
    }
}

record!(Asset {
    address: String,
    symbol: String,
    decimals: u8,
    asset_id: String
});
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Implementation {
    kind: String,
    address: String,
    code_hash: String,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultRuntime {
    code_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    implementation: Option<Implementation>,
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Descriptor {
    vault_id: String,
    chain_id: u64,
    address: String,
    family: String,
    asset: Asset,
    share_decimals: u8,
    execution_policy_id: String,
    descriptor_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    runtime: Option<VaultRuntime>,
}
record!(Policy { execution_policy_id: String, chain_id: u64, family: String, actions: Vec<String> });
record!(Entry {
    descriptor: Descriptor,
    deposit_enabled: bool
});
record!(Body { version: u8, revision: String, issued_at_ms: u64, valid_until_ms: u64, entries: Vec<Entry>, execution_policies: Vec<Policy> });
record!(Registry {
    body: Body,
    signature: String
});
record!(Reference {
    vault_id: String,
    descriptor_hash: String,
    registry_revision: String
});

fn json<T: for<'a> Deserialize<'a>>(input: &str, limit: usize) -> Result<T> {
    check(input.len() <= limit)?;
    serde_json::from_str(input).map_err(|_| SignerError::InvalidInput)
}

fn canonical(value: &impl Serialize) -> Result<String> {
    // serde_json without preserve_order sorts map keys by UTF-8 byte order.
    serde_json::to_value(value)
        .map(|v| v.to_string())
        .map_err(|_| SignerError::InvalidInput)
}

fn address(value: &str) -> bool {
    value.len() == 42
        && value.starts_with("0x")
        && value[2..]
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        && value[2..].bytes().any(|c| c != b'0')
}
fn family(value: &str) -> bool {
    matches!(value, "morpho-v1" | "morpho-v2" | "erc4626")
}
fn label(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b":._-".contains(&c))
}

fn asset_id(value: &str) -> bool {
    let account = |v: &str| {
        !v.is_empty()
            && v.bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_.-".contains(&c))
    };
    if let Some(v) = value.strip_prefix("nep141:") {
        return account(v);
    }
    if let Some(v) = value.strip_prefix("nep245:")
        && let Some((near, token)) = v.split_once(':')
    {
        return account(near)
            && !token.is_empty()
            && token
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c));
    }
    false
}

impl Descriptor {
    fn validate(&self) -> Result<()> {
        let asset = &self.asset;
        check(
            CHAIN_IDS.contains(&self.chain_id)
                && address(&self.address)
                && self.vault_id == format!("eip155:{}:{}", self.chain_id, self.address)
                && family(&self.family)
                && address(&asset.address)
                && asset.address != self.address
                && matches!(asset.symbol.as_str(), "USDC" | "USDT" | "USDG")
                && (8..=256).contains(&asset.asset_id.len())
                && asset_id(&asset.asset_id)
                && asset.decimals <= 36
                && self.share_decimals <= 36
                && label(&self.execution_policy_id),
        )?;
        if let Some(runtime) = &self.runtime {
            let valid_hash = |value: &str| {
                value.len() == 66
                    && value.starts_with("0x")
                    && value[2..]
                        .bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
                    && value[2..].bytes().any(|c| c != b'0')
                    && value != format!("{:#x}", keccak256([]))
            };
            check(valid_hash(&runtime.code_hash))?;
            if let Some(implementation) = &runtime.implementation {
                check(
                    implementation.kind == "eip1967"
                        && address(&implementation.address)
                        && implementation.address != self.address
                        && valid_hash(&implementation.code_hash),
                )?;
            }
        }
        let mut content = serde_json::to_value(self).map_err(|_| SignerError::InvalidInput)?;
        content
            .as_object_mut()
            .ok_or(SignerError::InvalidInput)?
            .remove("descriptorHash");
        check(self.descriptor_hash == format!("{:#x}", keccak256(canonical(&content)?)))
    }
}

fn verify(
    mut registry: Registry,
    reference: Reference,
    signer: &str,
    now: Option<u64>,
) -> Result<String> {
    let body = &mut registry.body;
    check(
        address(signer)
            && body.version == 1
            && body.entries.len() <= 256
            && body.execution_policies.len() <= 128
            && body.issued_at_ms < body.valid_until_ms
            && now.is_none_or(|clock| body.issued_at_ms <= clock && clock < body.valid_until_ms)
            && body.valid_until_ms <= 9_007_199_254_740_991
            && body.revision == reference.registry_revision
            && !body.revision.is_empty()
            && body.revision.len() <= 20
            && body.revision.bytes().all(|c| c.is_ascii_digit())
            && (body.revision == "0" || !body.revision.starts_with('0')),
    )?;
    body.entries
        .sort_by(|a, b| a.descriptor.vault_id.cmp(&b.descriptor.vault_id));
    body.execution_policies
        .sort_by(|a, b| a.execution_policy_id.cmp(&b.execution_policy_id));
    check(
        !body
            .entries
            .windows(2)
            .any(|w| w[0].descriptor.vault_id == w[1].descriptor.vault_id)
            && !body
                .execution_policies
                .windows(2)
                .any(|w| w[0].execution_policy_id == w[1].execution_policy_id),
    )?;
    for p in &body.execution_policies {
        check(
            label(&p.execution_policy_id)
                && family(&p.family)
                && CHAIN_IDS.contains(&p.chain_id)
                && (1..=6).contains(&p.actions.len())
                && p.actions.iter().collect::<HashSet<_>>().len() == p.actions.len()
                && p.actions.iter().all(|a| {
                    matches!(
                        a.as_str(),
                        "deposit"
                            | "withdraw"
                            | "redeem"
                            | "private-payout"
                            | "private-return"
                            | "gas-bootstrap"
                    )
                }),
        )?;
    }
    for e in &body.entries {
        let d = &e.descriptor;
        d.validate()?;
        check(body.execution_policies.iter().any(|p| {
            p.chain_id == d.chain_id
                && p.family == d.family
                && p.execution_policy_id == d.execution_policy_id
                && [
                    "deposit",
                    "private-payout",
                    "private-return",
                    "gas-bootstrap",
                ]
                .iter()
                .all(|a| p.actions.iter().any(|s| s == a))
                && p.actions.iter().any(|a| a == "redeem" || a == "withdraw")
        }))?;
    }
    let canonical_body = canonical(body)?;
    let message = format!("gizu:earn-vault-registry:v1\n{canonical_body}");
    let digest = keccak256(format!(
        "\x19Ethereum Signed Message:\n{}{message}",
        message.len()
    ));
    check(
        registry.signature.starts_with("0x")
            && registry.signature.len() == 132
            && registry.signature[2..]
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)),
    )?;
    let bytes = hex::decode(&registry.signature[2..]).map_err(|_| SignerError::InvalidInput)?;
    let sig = Signature::from_slice(&bytes[..64]).map_err(|_| SignerError::InvalidInput)?;
    let parity = match bytes[64] {
        0 | 1 => bytes[64],
        27 | 28 => bytes[64] - 27,
        _ => return Err(SignerError::InvalidInput),
    };
    let id = RecoveryId::from_byte(parity).ok_or(SignerError::InvalidInput)?;
    let key = VerifyingKey::recover_from_prehash(digest.as_ref(), &sig, id)
        .map_err(|_| SignerError::InvalidInput)?;
    check(crate::address(&key).eq_ignore_ascii_case(signer))?;
    let selected = body
        .entries
        .iter()
        .find(|e| {
            (now.is_none() || e.deposit_enabled)
                && e.descriptor.vault_id == reference.vault_id
                && e.descriptor.descriptor_hash == reference.descriptor_hash
        })
        .ok_or(SignerError::InvalidInput)?;
    let policy = body
        .execution_policies
        .iter()
        .find(|p| p.execution_policy_id == selected.descriptor.execution_policy_id)
        .ok_or(SignerError::InvalidInput)?;
    Ok(
        serde_json::json!({"descriptor": selected.descriptor, "policy": policy,
        "validUntilMs":body.valid_until_ms, "bodyHash": format!("{:#x}",keccak256(canonical_body))})
        .to_string(),
    )
}

pub(crate) fn now_ms() -> Result<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| SignerError::InvalidInput)?
        .as_millis()
        .try_into()
        .map_err(|_| SignerError::InvalidInput)
}

fn release_snapshot(
    registry_json: &str,
    ref_json: &str,
    now: Option<u64>,
) -> Result<serde_json::Value> {
    let signer = option_env!("GIZU_EARN_REGISTRY_SIGNER").ok_or(SignerError::InvalidInput)?;
    json(
        &verify(
            json(registry_json, 1_048_576)?,
            json(ref_json, 1024)?,
            signer,
            now,
        )?,
        8192,
    )
}

pub(crate) fn fresh_snapshot(registry_json: &str, ref_json: &str) -> Result<serde_json::Value> {
    release_snapshot(registry_json, ref_json, Some(now_ms()?))
}

/// Revalidates a saved journey against fresh admission without changing its sealed binding.
pub(crate) fn fresh_saved_snapshot(
    registry_json: &str,
    row: &serde_json::Value,
) -> Result<serde_json::Value> {
    let signer = option_env!("GIZU_EARN_REGISTRY_SIGNER").ok_or(SignerError::InvalidInput)?;
    saved_snapshot(registry_json, row, signer, now_ms()?)
}

fn saved_snapshot(
    registry_json: &str,
    row: &serde_json::Value,
    signer: &str,
    now: u64,
) -> Result<serde_json::Value> {
    validate_saved_earn_vault(row.to_string())?;
    let registry: Registry = json(registry_json, 1_048_576)?;
    let mut reference: Reference = json(&row["vaultRef"].to_string(), 1024)?;
    let saved_revision = reference
        .registry_revision
        .parse::<u128>()
        .map_err(|_| SignerError::InvalidInput)?;
    let current_revision = registry
        .body
        .revision
        .parse::<u128>()
        .map_err(|_| SignerError::InvalidInput)?;
    check(current_revision >= saved_revision)?;
    reference.registry_revision = registry.body.revision.clone();
    let snapshot: serde_json::Value = json(&verify(registry, reference, signer, Some(now))?, 8192)?;
    check(
        row["descriptor"] == snapshot["descriptor"]
            && row["executionPolicy"] == snapshot["policy"]
            && (current_revision != saved_revision
                || row["registryBodyHash"] == snapshot["bodyHash"]),
    )?;
    Ok(snapshot)
}

/// Resolves a fresh deposit descriptor using only the release build's trusted address.
#[uniffi::export]
pub fn validate_earn_vault_descriptor(registry_json: String, ref_json: String) -> Result<String> {
    canonical(&fresh_snapshot(&registry_json, &ref_json)?["descriptor"])
}

/// Reads an authenticated historical registry at its sealed revision for display and recovery.
/// This API conveys no authority to start a fresh operation.
#[uniffi::export]
pub fn resolve_sealed_earn_vault(registry_json: String, ref_json: String) -> Result<String> {
    canonical(&release_snapshot(&registry_json, &ref_json, None)?)
}

#[uniffi::export]
pub fn resolve_legacy_vault(profile_id: String) -> Result<String> {
    Ok(match profile_id.as_str() {
        "ethereum-usdc" => "eip155:1:0x55c1b6e461a6334b567baf0feb5d728715446f05",
        "robinhood-usdg" => "eip155:4663:0xbeeff033f34c046626b8d0a041844c5d1a5409dd",
        _ => return Err(SignerError::InvalidInput),
    }
    .to_owned())
}

/// Structural binding for already-authenticated wallet rows. This is not deposit admission.
#[uniffi::export]
pub fn validate_saved_earn_vault(row_json: String) -> Result<()> {
    let row: serde_json::Value = json(&row_json, 1_048_576)?;
    let d: Descriptor =
        serde_json::from_value(row["descriptor"].clone()).map_err(|_| SignerError::InvalidInput)?;
    d.validate()?;
    let r: Reference =
        serde_json::from_value(row["vaultRef"].clone()).map_err(|_| SignerError::InvalidInput)?;
    let p: Policy = serde_json::from_value(row["executionPolicy"].clone())
        .map_err(|_| SignerError::InvalidInput)?;
    let generation = row["walletGeneration"]
        .as_str()
        .ok_or(SignerError::InvalidInput)?;
    let draft = row["depositJourneyId"]
        .as_str()
        .ok_or(SignerError::InvalidInput)?;
    let cycle = row["cycleIndex"]
        .as_u64()
        .filter(|n| (1..=1_000_000).contains(n))
        .ok_or(SignerError::InvalidInput)?;
    let budget = row["distributionBudgetAtoms"]
        .as_str()
        .ok_or(SignerError::InvalidInput)?;
    let allocations = crate::earn_distribution::earn_distribution_allocations(
        row["distribution"].to_string(),
        budget.to_owned(),
        "0".to_owned(),
    )?;
    let slot = row["investmentSlot"]
        .as_u64()
        .ok_or(SignerError::InvalidInput)?;
    if let Some(reserve) = row.get("gasReserve") {
        let gas = reserve.get("gasAsset").ok_or(SignerError::InvalidInput)?;
        let amount = reserve["slotGasInputUsdcAtoms"]
            .as_str()
            .ok_or(SignerError::InvalidInput)?;
        let currency = gas["kind"].as_str();
        let zero = "0x0000000000000000000000000000000000000000";
        let address = gas["address"].as_str().ok_or(SignerError::InvalidInput)?;
        let symbol = gas["symbol"].as_str().ok_or(SignerError::InvalidInput)?;
        let id = gas["assetId"].as_str().ok_or(SignerError::InvalidInput)?;
        check(
            reserve.as_object().is_some_and(|o| o.len() == 2)
                && gas.as_object().is_some_and(|o| o.len() == 8)
                && gas["chainId"] == d.chain_id
                && gas["feeRoute"] == format!("gasReserve{}", d.chain_id)
                && (1..=12).contains(&symbol.len())
                && symbol.bytes().all(|b| b.is_ascii_alphanumeric())
                && (id.starts_with("nep141:") || id.starts_with("nep245:"))
                && id.len() <= 256
                && id.bytes().all(|b| b.is_ascii_graphic())
                && address.len() == 42
                && address.starts_with("0x")
                && address[2..]
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && ((currency == Some("native")
                    && gas["delivery"] == "direct-native"
                    && address == zero
                    && gas["decimals"] == 18)
                    || (currency == Some("erc20")
                        && gas["delivery"] == "erc20-transfer"
                        && address != zero
                        && gas["decimals"].as_u64().is_some_and(|n| n <= 36))),
        )?;
        crate::earn_distribution::earn_vault_gas_allocation(
            row["distribution"].to_string(),
            format!("invest:{slot}"),
            budget.into(),
            amount.into(),
            "0".into(),
            budget.into(),
        )?;
    }
    let body_hash = row["registryBodyHash"]
        .as_str()
        .ok_or(SignerError::InvalidInput)?;
    check(
        row["earnContractVersion"] == 3
            && !generation.is_empty()
            && generation.len() <= 128
            && (1..=128).contains(&draft.len())
            && draft
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            && row["intentId"] == format!("earn-v3:{generation}:{}:{cycle}", r.vault_id)
            && row["privateAccount"] == "shared"
            && row["depositFinished"].as_bool().is_some()
            && row
                .get("depositAbandoned")
                .is_none_or(|v| v.as_bool().is_some())
            && slot < allocations.len() as u64
            && body_hash.len() == 66
            && body_hash.starts_with("0x")
            && body_hash[2..]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            && row["chainId"] == d.chain_id
            && r.vault_id == d.vault_id
            && r.descriptor_hash == d.descriptor_hash
            && !r.registry_revision.is_empty()
            && r.registry_revision.len() <= 20
            && r.registry_revision.bytes().all(|c| c.is_ascii_digit())
            && (r.registry_revision == "0" || !r.registry_revision.starts_with('0'))
            && p.execution_policy_id == d.execution_policy_id
            && p.chain_id == d.chain_id
            && p.family == d.family
            && (1..=6).contains(&p.actions.len())
            && p.actions.iter().collect::<HashSet<_>>().len() == p.actions.len()
            && p.actions.iter().all(|a| {
                matches!(
                    a.as_str(),
                    "deposit"
                        | "withdraw"
                        | "redeem"
                        | "private-payout"
                        | "private-return"
                        | "gas-bootstrap"
                )
            }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    const REGISTRY: &str = include_str!("earn_vault_test_registry.json");
    const ROW: &str = include_str!("../../ios/Tests/Fixtures/vault-cycle-v3.json");
    const FIXTURE_SIGNER: &str = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";

    fn signed_registry(mut registry: Registry) -> String {
        registry
            .body
            .entries
            .sort_by(|a, b| a.descriptor.vault_id.cmp(&b.descriptor.vault_id));
        registry
            .body
            .execution_policies
            .sort_by(|a, b| a.execution_policy_id.cmp(&b.execution_policy_id));
        let body = canonical(&registry.body).unwrap();
        let message = format!("gizu:earn-vault-registry:v1\n{body}");
        let digest = keccak256(format!(
            "\x19Ethereum Signed Message:\n{}{message}",
            message.len()
        ));
        let mut secret = [0; 32];
        secret[31] = 1;
        let key = k256::ecdsa::SigningKey::from_slice(&secret).unwrap();
        let (signature, recovery) = key.sign_prehash_recoverable(digest.as_ref());
        let mut bytes = signature.to_bytes().to_vec();
        bytes.push(recovery.to_byte() + 27);
        registry.signature = hex::encode_prefixed(bytes);
        serde_json::to_string(&registry).unwrap()
    }

    #[test]
    fn saved_journey_accepts_new_registry_revision_without_changing_original_binding() {
        let row: serde_json::Value = json(ROW, 10000).unwrap();
        let original = row.clone();
        let mut newer: Registry = json(REGISTRY, 10000).unwrap();
        newer.body.revision = "14".into();
        // Publishing an unrelated vault must not strand the checkpointed journey.
        let mut unrelated = serde_json::to_value(&newer.body.entries[1]).unwrap();
        unrelated["descriptor"]["address"] =
            serde_json::json!("0x5555555555555555555555555555555555555555");
        unrelated["descriptor"]["vaultId"] =
            serde_json::json!("eip155:8453:0x5555555555555555555555555555555555555555");
        unrelated["descriptor"]
            .as_object_mut()
            .unwrap()
            .remove("descriptorHash");
        let hash = format!("{:#x}", keccak256(unrelated["descriptor"].to_string()));
        unrelated["descriptor"]["descriptorHash"] = serde_json::json!(hash);
        newer
            .body
            .entries
            .push(serde_json::from_value(unrelated).unwrap());
        let snapshot = saved_snapshot(&signed_registry(newer), &row, FIXTURE_SIGNER, 500).unwrap();
        assert_eq!(snapshot["descriptor"], row["descriptor"]);
        assert_eq!(snapshot["policy"], row["executionPolicy"]);
        assert_ne!(snapshot["bodyHash"], row["registryBodyHash"]);
        assert_eq!(row, original);
        assert_eq!(row["vaultRef"]["registryRevision"], "13");
        assert_eq!(row["cycleIndex"], 5);
        assert_eq!(row["walletGeneration"], "fixture-generation");
    }

    #[test]
    fn saved_journey_rejects_rollback_readmission_changes_and_stale_or_invalid_registry() {
        let row: serde_json::Value = json(ROW, 10000).unwrap();
        assert!(saved_snapshot(REGISTRY, &row, FIXTURE_SIGNER, 500).is_ok());
        for case in 0..10 {
            let mut registry: Registry = json(REGISTRY, 10000).unwrap();
            registry.body.revision = "14".into();
            match case {
                0 => {
                    registry.body.entries.remove(0);
                }
                1 => registry.body.entries[0].deposit_enabled = false,
                2 => {
                    registry.body.entries[0].descriptor.asset.symbol = "DAI".into();
                    let mut descriptor =
                        serde_json::to_value(&registry.body.entries[0].descriptor).unwrap();
                    descriptor.as_object_mut().unwrap().remove("descriptorHash");
                    registry.body.entries[0].descriptor.descriptor_hash =
                        format!("{:#x}", keccak256(descriptor.to_string()));
                }
                3 => registry.body.execution_policies[0]
                    .actions
                    .push("redeem".into()),
                4 => registry.body.revision = "12".into(),
                5 => {
                    registry.body.revision = "13".into();
                    registry.body.entries.pop();
                }
                6 => registry.body.valid_until_ms = 500,
                7 => registry.body.issued_at_ms = 501,
                8 => registry.body.execution_policies[0]
                    .actions
                    .retain(|a| a != "deposit"),
                9 => registry.body.revision = "014".into(),
                _ => unreachable!(),
            };
            assert!(
                saved_snapshot(&signed_registry(registry), &row, FIXTURE_SIGNER, 500).is_err(),
                "case {case}"
            );
        }
        let mut registry: Registry = json(REGISTRY, 10000).unwrap();
        registry.body.revision = "14".into();
        let signed = signed_registry(registry);
        assert!(
            saved_snapshot(
                &signed,
                &row,
                "0x1111111111111111111111111111111111111111",
                500
            )
            .is_err()
        );
    }

    #[test]
    fn base_usdc_fixture_keeps_actual_token_units_and_signed_saved_binding() {
        let registry = include_str!("../../ios/Tests/Fixtures/base-usdc-vault-registry.json");
        let row: serde_json::Value = json(
            include_str!("../../ios/Tests/Fixtures/base-usdc-vault-cycle.json"),
            10000,
        )
        .unwrap();
        validate_saved_earn_vault(row.to_string()).unwrap();
        let found = verify(
            json(registry, 10000).unwrap(),
            serde_json::from_value(row["vaultRef"].clone()).unwrap(),
            FIXTURE_SIGNER,
            Some(500),
        )
        .unwrap();
        let snapshot: serde_json::Value = json(&found, 8192).unwrap();
        assert_eq!(snapshot["bodyHash"], row["registryBodyHash"]);
        assert_eq!(
            snapshot["descriptor"]["asset"]["address"],
            "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
        );
        assert_eq!(snapshot["descriptor"]["asset"]["decimals"], 6);
    }

    #[test]
    fn signed_runtime_attestation_is_hashed_and_legacy_descriptors_keep_their_hash() {
        let row: serde_json::Value = json(ROW, 10000).unwrap();
        let original: Descriptor = serde_json::from_value(row["descriptor"].clone()).unwrap();
        original.validate().unwrap();
        assert_eq!(serde_json::to_value(&original).unwrap(), row["descriptor"]);
        let runtime = serde_json::json!({"codeHash":format!("0x{}","a".repeat(64)),"implementation":{"kind":"eip1967","address":"0x5555555555555555555555555555555555555555","codeHash":format!("0x{}","b".repeat(64))}});
        let mut value = row["descriptor"].clone();
        value["runtime"] = runtime;
        assert!(
            serde_json::from_value::<Descriptor>(value.clone())
                .unwrap()
                .validate()
                .is_err()
        );
        value.as_object_mut().unwrap().remove("descriptorHash");
        let digest = format!("{:#x}", keccak256(value.to_string()));
        value["descriptorHash"] = serde_json::json!(digest);
        serde_json::from_value::<Descriptor>(value.clone())
            .unwrap()
            .validate()
            .unwrap();
        for bad in [
            serde_json::json!({"codeHash":format!("0x{}","0".repeat(64))}),
            serde_json::json!({"codeHash":format!("0x{}","a".repeat(64)),"implementation":{"kind":"untrusted-module","address":"0x5555555555555555555555555555555555555555","codeHash":format!("0x{}","b".repeat(64))}}),
        ] {
            value["runtime"] = bad;
            value.as_object_mut().unwrap().remove("descriptorHash");
            let digest = format!("{:#x}", keccak256(value.to_string()));
            value["descriptorHash"] = serde_json::json!(digest);
            assert!(
                serde_json::from_value::<Descriptor>(value.clone())
                    .unwrap()
                    .validate()
                    .is_err()
            );
        }
    }

    #[test]
    fn nep245_token_id_preserves_case_but_near_account_stays_lowercase() {
        let row: serde_json::Value = json(ROW, 10000).unwrap();
        for (id, valid) in [
            (
                "nep245:v2_1.omni.hot.tg:143_2dmLwYWkCQKyTjeUPAsGJuiVLbFx",
                true,
            ),
            ("nep245:V2_1.omni.hot.tg:143_2dmLw", false),
            ("nep245:v2_1.omni.hot.tg:", false),
            ("nep141:Token.near", false),
        ] {
            let mut value = row["descriptor"].clone();
            value["asset"]["assetId"] = serde_json::json!(id);
            value.as_object_mut().unwrap().remove("descriptorHash");
            let digest = format!("{:#x}", keccak256(value.to_string()));
            value["descriptorHash"] = serde_json::json!(digest);
            let descriptor: Descriptor = serde_json::from_value(value).unwrap();
            assert_eq!(descriptor.validate().is_ok(), valid, "{id}");
            assert_eq!(descriptor.asset.asset_id, id);
        }
    }

    #[test]
    fn gas_reserve_freezes_an_exact_positive_slot_and_chain_specific_delivery_asset() {
        let mut row: serde_json::Value = json(ROW, 10000).unwrap();
        let chain = row["chainId"].clone();
        row["gasReserve"] = serde_json::json!({"slotGasInputUsdcAtoms":"100","gasAsset":{"kind":"native","chainId":chain,"delivery":"direct-native","symbol":"ETH","decimals":18,"feeRoute":format!("gasReserve{chain}"),"assetId":"nep141:test-gas.near","address":"0x0000000000000000000000000000000000000000"}});
        validate_saved_earn_vault(row.to_string()).unwrap();
        for (key, value) in [
            ("slotGasInputUsdcAtoms", serde_json::json!("0")),
            ("slotGasInputUsdcAtoms", serde_json::json!("3000000")),
            ("unknown", serde_json::json!(true)),
        ] {
            let mut bad = row.clone();
            bad["gasReserve"][key] = value;
            assert!(validate_saved_earn_vault(bad.to_string()).is_err());
        }
        let mut bad = row;
        bad["gasReserve"]["gasAsset"]["delivery"] = serde_json::json!("erc20-transfer");
        assert!(validate_saved_earn_vault(bad.to_string()).is_err());
    }
    #[test]
    fn incomplete_cycle_binding_cannot_enter_backup_v4() {
        let row: serde_json::Value = json(ROW, 10000).unwrap();
        for field in [
            "registryBodyHash",
            "walletGeneration",
            "intentId",
            "investmentSlot",
            "distribution",
            "depositJourneyId",
            "distributionBudgetAtoms",
            "cycleIndex",
        ] {
            let mut incomplete = row.clone();
            incomplete.as_object_mut().unwrap().remove(field);
            assert!(
                validate_saved_earn_vault(incomplete.to_string()).is_err(),
                "accepted missing {field}"
            );
        }
    }

    #[test]
    fn two_same_asset_vaults_are_isolated() {
        let fixture: Registry = json(REGISTRY, 10000).unwrap();
        for e in fixture.body.entries {
            let d = e.descriptor;
            let r = Reference {
                vault_id: d.vault_id.clone(),
                descriptor_hash: d.descriptor_hash.clone(),
                registry_revision: "13".into(),
            };
            let found =
                verify(json(REGISTRY, 10000).unwrap(), r, FIXTURE_SIGNER, Some(500)).unwrap();
            let snapshot: serde_json::Value = json(&found, 8192).unwrap();
            assert_eq!(
                canonical(&snapshot["descriptor"]).unwrap(),
                canonical(&d).unwrap()
            );
        }
    }

    #[test]
    fn cross_vault_revision_rejected() {
        let row: serde_json::Value = json(ROW, 10000).unwrap();
        for (field, value) in [
            ("registryRevision", "12"),
            (
                "vaultId",
                "eip155:8453:0x2222222222222222222222222222222222222222",
            ),
        ] {
            let mut reference = row["vaultRef"].clone();
            reference[field] = value.into();
            assert!(
                verify(
                    json(REGISTRY, 10000).unwrap(),
                    serde_json::from_value(reference).unwrap(),
                    FIXTURE_SIGNER,
                    Some(500)
                )
                .is_err()
            );
        }
        assert!(
            verify(
                json(REGISTRY, 10000).unwrap(),
                serde_json::from_value(row["vaultRef"].clone()).unwrap(),
                FIXTURE_SIGNER,
                Some(1000)
            )
            .is_err()
        );
        assert!(
            verify(
                json(REGISTRY, 10000).unwrap(),
                serde_json::from_value(row["vaultRef"].clone()).unwrap(),
                "0x1111111111111111111111111111111111111111",
                Some(500)
            )
            .is_err()
        );
        validate_saved_earn_vault(ROW.into()).unwrap();
    }
}

/// Builds a single descriptor-bound cycle for native atomic persistence. Both hosts pass
/// the full wallet history, including the legacy catalogue, and retain the returned row.
// Keep the native host ABI explicit about each authenticated local input.
#[allow(clippy::too_many_arguments)]
#[uniffi::export]
pub fn prepare_earn_vault_cycle(
    registry_json: String,
    ref_json: String,
    history_json: String,
    selected_cycle: u32,
    discovery_high_water: i32,
    generation: String,
    draft_id: String,
    gross_atoms: String,
    random: Vec<u8>,
) -> Result<String> {
    use serde_json::{Value, json as object};
    check(
        !generation.is_empty()
            && generation.len() <= 128
            && (1..=128).contains(&draft_id.len())
            && draft_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            && (-1..=1_000_000).contains(&discovery_high_water)
            && selected_cycle <= 1_000_000
            && !gross_atoms.starts_with('0')
            && gross_atoms.bytes().all(|b| b.is_ascii_digit()),
    )?;
    let reference: Reference = json(&ref_json, 1024)?;
    let revision = reference
        .registry_revision
        .parse::<u128>()
        .map_err(|_| SignerError::InvalidInput)?;
    let snapshot = fresh_snapshot(&registry_json, &ref_json)?;
    let history: Vec<Value> = json(&history_json, 8 * 1024 * 1024)?;
    let mut high_water = selected_cycle.max(discovery_high_water.max(0) as u32);
    let mut existing = None;
    for row in &history {
        let cycle = row["cycleIndex"]
            .as_u64()
            .filter(|n| *n <= 1_000_000)
            .ok_or(SignerError::InvalidInput)? as u32;
        high_water = high_water.max(cycle);
        if let Some(previous) = row["vaultRef"]["registryRevision"].as_str() {
            let previous_revision = previous
                .parse::<u128>()
                .map_err(|_| SignerError::InvalidInput)?;
            check(revision >= previous_revision)?;
            if revision == previous_revision {
                check(row["registryBodyHash"] == snapshot["bodyHash"])?;
            }
        }
        if row["depositJourneyId"] == draft_id {
            check(
                existing.is_none()
                    && row["vaultRef"]
                        == serde_json::to_value(&reference)
                            .map_err(|_| SignerError::InvalidInput)?
                    && row["walletGeneration"] == generation
                    && row["distributionBudgetAtoms"] == gross_atoms
                    && row["depositAbandoned"] != true
                    && row["depositFinished"] != true,
            )?;
            existing = Some(row);
        }
    }
    let descriptor = &snapshot["descriptor"];
    if let Some(row) = existing {
        validate_saved_earn_vault(row.to_string())?;
        return canonical(row);
    }
    let policy = &snapshot["policy"];
    check(high_water < 1_000_000)?;
    let cycle = high_water + 1;
    let choice = crate::swap::legs::choose_buy_legs(gross_atoms.clone(), random)?;
    canonical(&object!({
        "earnContractVersion":3, "descriptor":descriptor, "vaultRef":reference,
        "executionPolicy":policy, "registryBodyHash":snapshot["bodyHash"],
        "cycleIndex":cycle, "chainId":descriptor["chainId"], "walletGeneration":generation,
        "intentId":format!("earn-v3:{generation}:{}:{cycle}",reference.vault_id),
        "privateAccount":"shared", "depositJourneyId":draft_id, "depositFinished":false,
        "investmentSlot":0, "distributionBudgetAtoms":gross_atoms,
        "distribution":{"version":1,"weightsBps":choice.weights}
    }))
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultMinimumReturnScope {
    version: u8,
    vault: Reference,
    exit_transaction_hash: String,
    operation_id: String,
    revision: u64,
    source_owner: String,
    confidential_account: String,
    deposit_address: String,
    origin_asset: String,
    private_asset_id: String,
    amount_atoms: String,
    minimum_credit_atoms: String,
    return_transaction_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exit_user_operation_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    return_user_operation_hash: Option<String>,
}

/// Checks a pre-authenticated minimum settlement against the scope rebuilt from the native
/// signed child, canonical exit and sealed vault descriptor. The server authenticates both
/// opaque envelopes. Archived responses must go back through its authenticated replay endpoint.
/// The result is a displayed lower bound only and is never a source-credit/spending proof.
#[uniffi::export]
pub fn validate_earn_vault_return_scope(
    expected_scope_json: String,
    authenticated_evidence_json: String,
) -> Result<String> {
    use serde_json::Value;
    let scope: VaultMinimumReturnScope = json(&expected_scope_json, 8192)?;
    let evidence: Value = json(&authenticated_evidence_json, 512_000)?;
    let is_hash = |v: &str| {
        v.len() == 66
            && v.starts_with("0x")
            && v[2..]
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            && v[2..].bytes().any(|c| c != b'0')
    };
    let positive = |v: &str| {
        !v.is_empty()
            && v.len() <= 78
            && !v.starts_with('0')
            && v.bytes().all(|c| c.is_ascii_digit())
            && v.parse::<alloy_primitives::U256>().is_ok()
    };
    let mut vault_id = scope.vault.vault_id.split(':');
    check(
        vault_id.next() == Some("eip155")
            && vault_id
                .next()
                .is_some_and(|s| CHAIN_IDS.iter().any(|v| v.to_string() == s))
            && vault_id.next().is_some_and(address)
            && vault_id.next().is_none()
            && is_hash(&scope.vault.descriptor_hash)
            && scope
                .vault
                .registry_revision
                .parse::<u64>()
                .is_ok_and(|v| v.to_string() == scope.vault.registry_revision),
    )?;
    match (
        &scope.exit_user_operation_hash,
        &scope.return_user_operation_hash,
    ) {
        (None, None) => (),
        (Some(exit), Some(returned)) => check(
            is_hash(exit)
                && is_hash(returned)
                && exit != returned
                && scope.vault.vault_id.starts_with("eip155:8453:"),
        )?,
        _ => return Err(SignerError::InvalidInput),
    }
    check(
        scope.version == 3
            && (1..=128).contains(&scope.operation_id.len())
            && scope
                .operation_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
            && scope.revision > 0
            && address(&scope.source_owner)
            && address(&scope.confidential_account)
            && address(&scope.deposit_address)
            && scope.source_owner != scope.confidential_account
            && scope.source_owner != scope.deposit_address
            && scope.deposit_address != scope.confidential_account
            && is_hash(&scope.exit_transaction_hash)
            && is_hash(&scope.return_transaction_hash)
            && scope.exit_transaction_hash != scope.return_transaction_hash
            && scope.private_asset_id == crate::swap::pins::PRIVATE_USDC_ASSET
            && (scope.origin_asset.starts_with("nep141:")
                || scope.origin_asset.starts_with("nep245:"))
            && positive(&scope.amount_atoms)
            && positive(&scope.minimum_credit_atoms),
    )?;
    check(
        evidence["scope"] == serde_json::to_value(&scope).map_err(|_| SignerError::InvalidInput)?
            && evidence["vault"] == evidence["scope"]["vault"]
            && evidence["exitTransactionHash"] == scope.exit_transaction_hash
            && evidence["operationId"] == scope.operation_id
            && evidence["revision"] == scope.revision
            && evidence["assetId"] == scope.private_asset_id
            && evidence["status"] == "minimumReceived"
            && evidence["verification"] == "minimum-return-v1"
            && evidence["authenticated"] == true
            && evidence["operationScoped"] == true
            && evidence["spendingAuthorized"] == false
            && evidence["exactAmountKnown"] == false
            && evidence["verifiedMinimumAtoms"] == scope.minimum_credit_atoms
            && [
                "creditedAtoms",
                "sourceCredit",
                "sourceCreditEnvelope",
                "settlementEnvelope",
            ]
            .iter()
            .all(|k| evidence.get(*k).is_none()),
    )?;
    for (field, expected) in [
        ("transactionHash", &scope.return_transaction_hash),
        ("depositAddress", &scope.deposit_address),
        ("confidentialAddress", &scope.confidential_account),
    ] {
        check(
            evidence[field]
                .as_str()
                .is_some_and(|v| v.eq_ignore_ascii_case(expected)),
        )?;
    }
    for field in ["minimumReturnEnvelope", "vaultMinimumReturnEnvelope"] {
        let token = evidence[field].as_str().ok_or(SignerError::InvalidInput)?;
        let parts: Vec<_> = token.split('.').collect();
        check(
            token.len() <= 180_000
                && parts.len() == 4
                && parts[0] == "v1"
                && parts[1].len() == 16
                && parts[2].len() == 22
                && parts[1..].iter().all(|s| {
                    !s.is_empty()
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
                }),
        )?;
    }
    Ok(scope.minimum_credit_atoms)
}

#[cfg(test)]
mod minimum_return_scope_tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn bundled_returns_require_both_distinct_operation_hashes_inside_the_scope() {
        let golden: Value = serde_json::from_str(include_str!(
            "../../ios/Tests/Fixtures/vault-minimum-return-v3.json"
        ))
        .unwrap();
        let mut expected = golden["scope"].clone();
        let mut evidence = golden["evidence"].clone();
        expected["vault"]["vaultId"] =
            serde_json::json!("eip155:8453:0x1111111111111111111111111111111111111111");
        expected["originAsset"] = expected["privateAssetId"].clone();
        evidence["vault"] = expected["vault"].clone();
        expected["exitUserOperationHash"] = serde_json::json!(format!("0x{}", "1".repeat(64)));
        expected["returnUserOperationHash"] = serde_json::json!(format!("0x{}", "2".repeat(64)));
        evidence["scope"] = expected.clone();
        assert!(
            validate_earn_vault_return_scope(expected.to_string(), evidence.to_string()).is_ok()
        );
        evidence["scope"]["returnUserOperationHash"] =
            serde_json::json!(format!("0x{}", "3".repeat(64)));
        assert!(
            validate_earn_vault_return_scope(expected.to_string(), evidence.to_string()).is_err()
        );
        expected
            .as_object_mut()
            .unwrap()
            .remove("exitUserOperationHash");
        evidence["scope"] = expected.clone();
        assert!(
            validate_earn_vault_return_scope(expected.to_string(), evidence.to_string()).is_err()
        );
    }

    #[test]
    fn native_scope_matches_only_pre_authenticated_operation_bound_minimum() {
        let golden: Value = serde_json::from_str(include_str!(
            "../../ios/Tests/Fixtures/vault-minimum-return-v3.json"
        ))
        .unwrap();
        let expected = &golden["scope"];
        let evidence = &golden["evidence"];
        assert_eq!(
            validate_earn_vault_return_scope(expected.to_string(), evidence.to_string()).unwrap(),
            "990000"
        );
        for field in [
            "exitTransactionHash",
            "sourceOwner",
            "confidentialAccount",
            "revision",
            "operationId",
            "originAsset",
            "privateAssetId",
            "returnTransactionHash",
            "depositAddress",
            "amountAtoms",
            "minimumCreditAtoms",
            "vault",
        ] {
            let mut changed = evidence.clone();
            changed["scope"][field] = serde_json::json!("other");
            assert!(
                validate_earn_vault_return_scope(expected.to_string(), changed.to_string())
                    .is_err()
            );
        }
        for field in ["spendingAuthorized", "exactAmountKnown"] {
            let mut changed = evidence.clone();
            changed[field] = Value::Bool(true);
            assert!(
                validate_earn_vault_return_scope(expected.to_string(), changed.to_string())
                    .is_err()
            );
        }
    }
}
