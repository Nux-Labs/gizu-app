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
record!(Descriptor {
    vault_id: String,
    chain_id: u64,
    address: String,
    family: String,
    asset: Asset,
    share_decimals: u8,
    execution_policy_id: String,
    descriptor_hash: String
});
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

impl Descriptor {
    fn validate(&self) -> Result<()> {
        let asset = &self.asset;
        let asset_key = asset
            .asset_id
            .strip_prefix("nep141:")
            .or_else(|| asset.asset_id.strip_prefix("nep245:"))
            .unwrap_or("");
        check(
            CHAIN_IDS.contains(&self.chain_id)
                && address(&self.address)
                && self.vault_id == format!("eip155:{}:{}", self.chain_id, self.address)
                && family(&self.family)
                && address(&asset.address)
                && asset.address != self.address
                && matches!(asset.symbol.as_str(), "USDC" | "USDT" | "USDG")
                && (8..=256).contains(&asset.asset_id.len())
                && !asset_key.is_empty()
                && asset_key
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_.:-".contains(&c))
                && asset.decimals <= 36
                && self.share_decimals <= 36
                && label(&self.execution_policy_id),
        )?;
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
    check(
        row["earnContractVersion"] == 3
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
