//! Select one saved native child for dispatch or reconciliation. Completed and uncertain
//! children never receive a second execution request.
use crate::SignerError;
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Clone, Copy, PartialEq, Deserialize, uniffi::Enum)]
#[serde(rename_all = "kebab-case")]
pub enum EarnChildEngine {
    SourceFunding,
    PrivateCredit,
    PrivatePayout,
    GasBootstrap,
    VaultDeposit,
    VerifyShares,
    VaultWithdraw,
    PrivateReturn,
    VerifyCredit,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
enum Status {
    Prepared,
    Signed,
    Submitted,
    Uncertain,
    Complete,
    Failed,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Child {
    child_id: String,
    engine: EarnChildEngine,
    status: Status,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct State {
    earn_contract_version: u8,
    #[serde(default)]
    joint_payout_receipts: bool,
    #[serde(default)]
    allow_prepared_payouts: bool,
    children: Vec<Child>,
}

#[derive(uniffi::Enum)]
pub enum EarnNextAction {
    RunPrepared {
        child_id: String,
        engine: EarnChildEngine,
    },
    Reconcile {
        child_id: String,
        engine: EarnChildEngine,
    },
    RecoveryRequired {
        child_id: String,
    },
    Complete,
}

#[uniffi::export]
pub fn next_earn_action(state_json: String) -> Result<EarnNextAction, SignerError> {
    if state_json.len() > 65536 {
        return Err(SignerError::InvalidInput);
    }
    let state: State = serde_json::from_str(&state_json).map_err(|_| SignerError::InvalidInput)?;
    if state.earn_contract_version != 3 || !(1..=128).contains(&state.children.len()) {
        return Err(SignerError::InvalidInput);
    }
    let mut seen = HashSet::new();
    for child in &state.children {
        if child.child_id.is_empty()
            || child.child_id.len() > 128
            || !child
                .child_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_:.".contains(&c))
            || !seen.insert(&child.child_id)
        {
            return Err(SignerError::InvalidInput);
        }
    }
    if state.allow_prepared_payouts && !state.joint_payout_receipts {
        return Err(SignerError::InvalidInput);
    }
    let Some(first) = state
        .children
        .iter()
        .position(|c| c.status != Status::Complete)
    else {
        return Ok(EarnNextAction::Complete);
    };
    let action = |child: &Child| match child.status {
        Status::Complete => EarnNextAction::Complete,
        Status::Prepared => EarnNextAction::RunPrepared {
            child_id: child.child_id.clone(),
            engine: child.engine,
        },
        Status::Signed | Status::Submitted | Status::Uncertain => EarnNextAction::Reconcile {
            child_id: child.child_id.clone(),
            engine: child.engine,
        },
        Status::Failed => EarnNextAction::RecoveryRequired {
            child_id: child.child_id.clone(),
        },
    };
    if state.joint_payout_receipts && state.children[first].engine == EarnChildEngine::PrivatePayout
    {
        // Only the current contiguous payout stage has a shared receipt. Its
        // immutable siblings may be signed while earlier ones await that receipt.
        // The native host independently enforces the existing live grant.
        let end = first
            + state.children[first..]
                .iter()
                .take_while(|c| c.engine == EarnChildEngine::PrivatePayout)
                .count();
        if state.children[end..]
            .iter()
            .any(|c| c.status != Status::Prepared)
        {
            return Err(SignerError::InvalidInput);
        }
        let group = &state.children[first..end];
        if let Some(failed) = group.iter().find(|c| c.status == Status::Failed) {
            return Ok(action(failed));
        }
        if state.allow_prepared_payouts
            && let Some(prepared) = group.iter().find(|c| c.status == Status::Prepared)
        {
            return Ok(action(prepared));
        }
        if let Some(waiting) = group.iter().find(|c| {
            matches!(
                c.status,
                Status::Signed | Status::Submitted | Status::Uncertain
            )
        }) {
            return Ok(action(waiting));
        }
        return Ok(action(&state.children[first]));
    }
    if state.children[first + 1..]
        .iter()
        .any(|c| c.status != Status::Prepared)
    {
        return Err(SignerError::InvalidInput);
    }
    Ok(action(&state.children[first]))
}

use crate::earn_execution::{
    EarnExecutionOperation, EarnExecutionState, NativeSignedEarnTransaction,
};
use crate::earn_vault::{
    fresh_saved_snapshot, now_ms, resolve_legacy_vault, validate_saved_earn_vault,
};
use alloy_primitives::keccak256;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

/// Private host wrapper for the existing Ethereum deposit transaction builder. Released
/// v1/v2 operation constructors and their signed payloads are unchanged.
#[derive(uniffi::Object)]
pub struct EarnVaultOperationV3 {
    core: Arc<EarnExecutionOperation>,
    binding: String,
    revision: u64,
    expires_at_ms: u64,
    approved_hash: Mutex<Option<String>>,
    observation: Mutex<Option<(EarnExecutionState, crate::NativeGasReference)>>,
}

#[uniffi::export]
impl EarnVaultOperationV3 {
    /// All parameters originate within the native host. The host loads the encrypted
    /// row and supplies the selected investment slot and current wallet generation.
    #[uniffi::constructor]
    pub fn new(
        registry_json: String,
        saved_row_json: String,
        wallet_generation: String,
        slot: u32,
        proposal_json: String,
        entropy: Vec<u8>,
    ) -> Result<Arc<Self>, SignerError> {
        let mut entropy = Zeroizing::new(entropy);
        validate_saved_earn_vault(saved_row_json.clone())?;
        if proposal_json.len() > 65536
            || wallet_generation.is_empty()
            || wallet_generation.len() > 128
        {
            return Err(SignerError::InvalidInput);
        }
        let row: Value =
            serde_json::from_str(&saved_row_json).map_err(|_| SignerError::InvalidInput)?;
        let verified = fresh_saved_snapshot(&registry_json, &row)?;
        let descriptor = &verified["descriptor"];
        let p: Value =
            serde_json::from_str(&proposal_json).map_err(|_| SignerError::InvalidInput)?;
        let deadline = verified["validUntilMs"]
            .as_u64()
            .ok_or(SignerError::InvalidInput)?;
        let revision = p["revision"].as_u64().ok_or(SignerError::InvalidInput)?;
        if row["walletGeneration"] != wallet_generation
            || &row["descriptor"] != descriptor
            || slot > 4
            || row["investmentSlot"] != slot
            || row["distribution"]["weightsBps"]
                .as_array()
                .is_none_or(|w| (slot as usize) >= w.len())
            || row["cycleIndex"].as_u64().is_none()
            || p["cycleIndex"] != row["cycleIndex"]
            || p["investmentSlot"] != slot
            || p["kind"] != "vaultDeposit"
            || descriptor["family"] != "morpho-v2"
            || descriptor["chainId"] != 1
            || descriptor["asset"]["decimals"] != 6
            || descriptor["asset"]["symbol"] != "USDC"
            || descriptor["shareDecimals"] != 18
            || !descriptor["asset"]["address"]
                .as_str()
                .is_some_and(|a| a.eq_ignore_ascii_case(crate::earn_execution::ETHEREUM_EARN_USDC))
            || descriptor["vaultId"] != resolve_legacy_vault("ethereum-usdc".into())?
            || descriptor["executionPolicyId"] != "ethereum-morpho-v2-deposit-v1"
            || row["executionPolicy"] != verified["policy"]
        {
            return Err(SignerError::InvalidInput);
        }
        let binding = json!({"domain":"gizu:earn-vault-operation:v3","vaultRef":row["vaultRef"],"policy":row["executionPolicy"],"walletGeneration":wallet_generation,"cycleIndex":row["cycleIndex"],"slot":slot,"operationId":p["operationId"],"revision":revision}).to_string();
        let core = EarnExecutionOperation::new(proposal_json, std::mem::take(&mut *entropy))?;
        Ok(Arc::new(Self {
            core,
            binding,
            revision,
            expires_at_ms: deadline,
            approved_hash: Mutex::new(None),
            observation: Mutex::new(None),
        }))
    }
    pub fn prepare(&self, snapshot_json: String) -> Result<String, SignerError> {
        if snapshot_json.len() > 65536 {
            return Err(SignerError::InvalidInput);
        }
        let snapshot =
            serde_json::from_str(&snapshot_json).map_err(|_| SignerError::InvalidInput)?;
        let review = self.core.prepare(self.revision, snapshot)?;
        Ok(json!({"binding":serde_json::from_str::<Value>(&self.binding).map_err(|_| SignerError::InvalidInput)?,"review":review,"reviewHash":self.bound_hash()?}).to_string())
    }
    pub fn prepared_calls(
        &self,
    ) -> Result<Vec<crate::earn_execution::EarnExecutionCall>, SignerError> {
        self.core.prepared_calls()
    }
    pub fn approve(&self, review_hash: String, now_ms: u64) -> Result<(), SignerError> {
        if crate::earn_vault::now_ms()? >= self.expires_at_ms
            || now_ms >= self.expires_at_ms
            || review_hash != self.bound_hash()?
        {
            self.core.invalidate();
            return Err(SignerError::InvalidInput);
        }
        self.core.approve(self.revision, self.core.review_hash()?)?;
        *self
            .approved_hash
            .lock()
            .map_err(|_| SignerError::CryptoFailed)? = Some(review_hash);
        Ok(())
    }
    /// Native RPC observations are consumed once per signed child, including nonce and canonical block checks.
    pub fn observe_for_signing(
        &self,
        state: EarnExecutionState,
        reference: crate::NativeGasReference,
    ) -> Result<(), SignerError> {
        let mut observation = self
            .observation
            .lock()
            .map_err(|_| SignerError::CryptoFailed)?;
        if observation.is_some()
            || self
                .approved_hash
                .lock()
                .map_err(|_| SignerError::CryptoFailed)?
                .is_none()
        {
            return Err(SignerError::InvalidInput);
        }
        *observation = Some((state, reference));
        Ok(())
    }
    pub fn sign(&self, expected_revision: u64) -> Result<NativeSignedEarnTransaction, SignerError> {
        if now_ms()? >= self.expires_at_ms || expected_revision != self.revision {
            self.core.invalidate();
            return Err(SignerError::InvalidInput);
        }
        let (state, reference) = self
            .observation
            .lock()
            .map_err(|_| SignerError::CryptoFailed)?
            .take()
            .ok_or(SignerError::InvalidInput)?;
        let mut signed =
            self.core
                .sign_next_with_canonical_reference(expected_revision, state, reference)?;
        signed.review_hash = self
            .approved_hash
            .lock()
            .map_err(|_| SignerError::CryptoFailed)?
            .clone()
            .ok_or(SignerError::InvalidInput)?;
        Ok(signed)
    }
    pub fn invalidate(&self) {
        self.core.invalidate();
    }
}
impl EarnVaultOperationV3 {
    fn bound_hash(&self) -> Result<String, SignerError> {
        Ok(format!(
            "{:#x}",
            keccak256(json!([self.binding, self.core.review_hash()?]).to_string())
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joint_private_payouts_only_advance_siblings_under_the_existing_live_grant() {
        let base = json!({"earnContractVersion":3,"jointPayoutReceipts":true,"allowPreparedPayouts":true,"children":[{"childId":"fund","engine":"source-funding","status":"complete"},{"childId":"p0","engine":"private-payout","status":"submitted"},{"childId":"p1","engine":"private-payout","status":"prepared"},{"childId":"gas","engine":"gas-bootstrap","status":"prepared"}]});
        assert!(
            matches!(next_earn_action(base.to_string()).unwrap(),EarnNextAction::RunPrepared{child_id,..} if child_id=="p1")
        );
        let mut read = base.clone();
        read["allowPreparedPayouts"] = json!(false);
        assert!(
            matches!(next_earn_action(read.to_string()).unwrap(),EarnNextAction::Reconcile{child_id,..} if child_id=="p0")
        );
        let mut signed = base.clone();
        signed["children"][2]["status"] = json!("signed");
        assert!(
            matches!(next_earn_action(signed.to_string()).unwrap(),EarnNextAction::Reconcile{child_id,..} if child_id=="p0")
        );
        let mut failed = base.clone();
        failed["children"][2]["status"] = json!("failed");
        assert!(
            matches!(next_earn_action(failed.to_string()).unwrap(),EarnNextAction::RecoveryRequired{child_id} if child_id=="p1")
        );
        let mut skipped = base.clone();
        skipped["children"][3]["status"] = json!("submitted");
        assert!(next_earn_action(skipped.to_string()).is_err());
        let mut dependent = base.clone();
        dependent["children"][0]["status"] = json!("submitted");
        assert!(next_earn_action(dependent.to_string()).is_err());
    }

    #[test]
    fn completed_children_are_never_replayed() {
        let first = json!({"childId":"source","engine":"source-funding","status":"complete"});
        for status in ["signed", "submitted", "uncertain"] {
            let next = json!({"childId":"payout","engine":"private-payout","status":status});
            let state = json!({"earnContractVersion":3,"children":[first,next]});
            assert!(
                matches!(next_earn_action(state.to_string()).unwrap(),EarnNextAction::Reconcile{child_id,..} if child_id=="payout")
            );
        }
        for children in [
            json!([first, first]),
            json!([{"childId":"p","engine":"private-payout","status":"prepared"},first]),
        ] {
            assert!(
                next_earn_action(json!({"earnContractVersion":3,"children":children}).to_string())
                    .is_err()
            );
        }
    }
}
