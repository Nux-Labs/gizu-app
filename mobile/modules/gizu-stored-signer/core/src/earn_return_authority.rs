//! Purpose-limited native owner authentication for a canonical saved vault exit.
//! Native verifies the receipt and existing bounded grant before approval. No
//! arbitrary-message or public Account-1 signing API is provided.
use crate::{
    SignerError, address,
    earn_guarded::{addr, decimal, hash, parse, require},
    earn_vault::{now_ms, resolve_sealed_earn_vault, validate_saved_earn_vault},
};
use alloy_primitives::{hex, keccak256};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;
type Result<T> = std::result::Result<T, SignerError>;
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReturnTransport {
    kind: String,
    maximum_fee_token_atoms: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    vault: Value,
    operation_id: String,
    revision: u32,
    owner: String,
    confidential_account: String,
    exit_transaction_hash: String,
    assets_atoms: String,
    min_credit_usdc_atoms: String,
    max_provider_fee_bps: u32,
    max_gas_cost_atoms: String,
    deadline: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exit_user_operation_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    return_transport: Option<ReturnTransport>,
}
struct State {
    seed: Option<Zeroizing<[u8; 64]>>,
    chain: u64,
    cycle: u32,
    slot: u32,
    request: Request,
    message: String,
    review: String,
    hash: String,
    approved: bool,
    started: Instant,
    lifetime: Duration,
    expires: u64,
}
impl State {
    fn live(&mut self) -> Result<()> {
        if now_ms()? >= self.expires || self.started.elapsed() >= self.lifetime {
            self.seed = None;
            return Err(SignerError::Expired);
        }
        require(self.seed.is_some())
    }
}
#[derive(uniffi::Object)]
pub struct EarnVaultReturnAuthorizationV3 {
    state: Mutex<State>,
}
#[uniffi::export]
impl EarnVaultReturnAuthorizationV3 {
    /// All inputs are loaded from native sealed scope; native confirms canonical
    /// exit provenance and bounded financial authority before approve/sign.
    #[uniffi::constructor]
    pub fn new(
        registry_json: String,
        saved_row_json: String,
        request_json: String,
        entropy: Vec<u8>,
    ) -> Result<Arc<Self>> {
        let entropy = Zeroizing::new(entropy);
        validate_saved_earn_vault(saved_row_json.clone())?;
        let row: Value = parse(&saved_row_json, 1_048_576)?;
        let verified: Value = parse(
            &resolve_sealed_earn_vault(registry_json, row["vaultRef"].to_string())?,
            8192,
        )?;
        Self::from_verified(row, verified, request_json, entropy.to_vec())
    }
    pub fn review_hash(&self) -> Result<String> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        Ok(s.hash.clone())
    }
    pub fn review_text(&self) -> Result<String> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        Ok(s.review.clone())
    }
    /// Existing verified bounded journey authority must validate and bind this
    /// exact receipt/quote request hash; this is not a second product ceremony.
    pub fn approve(&self, review_hash: String) -> Result<()> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        require(!s.approved && s.hash == review_hash)?;
        s.approved = true;
        Ok(())
    }
    pub fn sign(&self) -> Result<String> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        require(s.approved)?;
        let seed = s.seed.take().ok_or(SignerError::Expired)?;
        s.approved = false;
        let key =
            crate::earn_distribution::earn_investment_key(&seed, s.chain, s.cycle, Some(s.slot))?;
        let sig =
            crate::swap::evm::sign(&key, crate::swap::evm::personal_hash(s.message.as_bytes()))?;
        let mut bytes = Vec::from(sig.r);
        bytes.extend(sig.s);
        bytes.push(sig.y_parity + 27);
        Ok(json!({"message":s.message,"signature":hex::encode_prefixed(bytes),"owner":s.request.owner,"operationId":s.request.operation_id,"revision":s.request.revision}).to_string())
    }
    pub fn invalidate(&self) {
        if let Ok(mut s) = self.state.lock() {
            s.seed = None;
            s.approved = false
        }
    }
}
impl EarnVaultReturnAuthorizationV3 {
    fn from_verified(
        row: Value,
        verified: Value,
        request_json: String,
        entropy: Vec<u8>,
    ) -> Result<Arc<Self>> {
        let entropy = Zeroizing::new(entropy);
        validate_saved_earn_vault(row.to_string())?;
        let mut request: Request = parse(&request_json, 16384)?;
        require(
            verified["descriptor"] == row["descriptor"]
                && verified["policy"] == row["executionPolicy"]
                && verified["bodyHash"] == row["registryBodyHash"]
                && request.vault == row["vaultRef"]
                && row["executionPolicy"]["actions"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|v| v == "private-return")),
        )?;
        let chain = row["chainId"].as_u64().ok_or(SignerError::InvalidInput)?;
        let cycle = row["cycleIndex"]
            .as_u64()
            .ok_or(SignerError::InvalidInput)? as u32;
        let slot = row["investmentSlot"]
            .as_u64()
            .ok_or(SignerError::InvalidInput)? as u32;
        let seed = crate::roles::seed_from_entropy(entropy.to_vec())?;
        let owner = address(
            crate::earn_distribution::earn_investment_key(&seed, chain, cycle, Some(slot))?
                .private_key()
                .verifying_key(),
        );
        let c = address(
            crate::roles::derive_key(&seed, 2)?
                .private_key()
                .verifying_key(),
        );
        require(
            addr(&request.owner)? == addr(&owner)?
                && addr(&request.confidential_account)? == addr(&c)?
                && request.revision > 0
                && request.revision <= i32::MAX as u32
                && (1..=128).contains(&request.operation_id.len())
                && request
                    .operation_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
                && request.max_provider_fee_bps <= 100
                && decimal(&request.assets_atoms)? > alloy_primitives::U256::ZERO
                && decimal(&request.min_credit_usdc_atoms)? > alloy_primitives::U256::ZERO
                && decimal(&request.max_gas_cost_atoms)? > alloy_primitives::U256::ZERO,
        )?;
        hash(&request.exit_transaction_hash)?;
        match (&request.exit_user_operation_hash, &request.return_transport) {
            (None, None) => (),
            (Some(h), Some(t)) => {
                hash(h)?;
                require(
                    chain == 8453
                        && t.kind == "entrypoint-v0.8"
                        && decimal(&t.maximum_fee_token_atoms)? > alloy_primitives::U256::ZERO
                        && decimal(&t.maximum_fee_token_atoms)?
                            <= decimal(&request.max_gas_cost_atoms)?,
                )?;
            }
            _ => return Err(SignerError::InvalidInput),
        }

        let now = now_ms()?;
        let expires = u64::try_from(decimal(&request.deadline)?)
            .map_err(|_| SignerError::InvalidInput)?
            .checked_mul(1000)
            .ok_or(SignerError::InvalidInput)?;
        require(expires > now && expires - now <= 600000)?;
        request.owner = request.owner.to_lowercase();
        request.confidential_account = request.confidential_account.to_lowercase();
        let message = authorization_message(&request)?;
        let review=json!({"domain":"gizu:earn-vault-return-authority:v3","walletGeneration":row["walletGeneration"],"intentId":row["intentId"],"cycleIndex":cycle,"investmentSlot":slot,"message":message}).to_string();
        let digest = format!("{:#x}", keccak256(&review));
        Ok(Arc::new(Self {
            state: Mutex::new(State {
                seed: Some(seed),
                chain,
                cycle,
                slot,
                request,
                message,
                review,
                hash: digest,
                approved: false,
                started: Instant::now(),
                lifetime: Duration::from_millis(expires - now),
                expires,
            }),
        }))
    }
}

fn authorization_message(request: &Request) -> Result<String> {
    Ok(format!(
        "Gizu Earn vault return v3\n{}",
        serde_json::to_value(request).map_err(|_| SignerError::InvalidInput)?
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (Value, Value, Value) {
        let row: Value =
            serde_json::from_str(include_str!("../../ios/Tests/Fixtures/vault-cycle-v3.json"))
                .unwrap();
        let verified = json!({"descriptor":row["descriptor"],"policy":row["executionPolicy"],"bodyHash":row["registryBodyHash"]});
        let seed = crate::roles::seed_from_entropy(vec![0; 32]).unwrap();
        let owner = address(
            crate::earn_distribution::earn_investment_key(&seed, 8453, 5, Some(0))
                .unwrap()
                .private_key()
                .verifying_key(),
        );
        let c = address(
            crate::roles::derive_key(&seed, 2)
                .unwrap()
                .private_key()
                .verifying_key(),
        );
        let request = json!({"vault":row["vaultRef"],"operationId":"return_1","revision":2,"owner":owner,"confidentialAccount":c,"exitTransactionHash":format!("0x{}","1".repeat(64)),"assetsAtoms":"1000000","minCreditUsdcAtoms":"990000","maxProviderFeeBps":100,"maxGasCostAtoms":"600000000000000","deadline":(now_ms().unwrap()/1000+120).to_string()});
        (row, verified, request)
    }
    #[test]
    fn sponsored_authorization_binds_exit_operation_and_usdc_fee_without_changing_legacy_messages()
    {
        let (row, verified, mut request) = fixture();
        request["exitUserOperationHash"] = json!(format!("0x{}", "3".repeat(64)));
        request["returnTransport"] = json!({"kind":"entrypoint-v0.8","maximumFeeTokenAtoms":"5"});
        let op = EarnVaultReturnAuthorizationV3::from_verified(
            row.clone(),
            verified.clone(),
            request.to_string(),
            vec![0; 32],
        )
        .unwrap();
        assert!(op.review_text().unwrap().contains("entrypoint-v0.8"));
        let h = op.review_hash().unwrap();
        request["returnTransport"]["maximumFeeTokenAtoms"] = json!("6");
        let changed = EarnVaultReturnAuthorizationV3::from_verified(
            row.clone(),
            verified.clone(),
            request.to_string(),
            vec![0; 32],
        )
        .unwrap();
        assert_ne!(h, changed.review_hash().unwrap());
        request
            .as_object_mut()
            .unwrap()
            .remove("exitUserOperationHash");
        assert!(
            EarnVaultReturnAuthorizationV3::from_verified(
                row,
                verified,
                request.to_string(),
                vec![0; 32]
            )
            .is_err()
        );
    }

    #[test]
    fn owner_authorization_matches_backend_and_installed_viem_personal_hash() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../ios/Tests/Fixtures/vault-return-authorization-v3.json"
        ))
        .unwrap();
        let request: Request = serde_json::from_value(fixture["request"].clone()).unwrap();
        let message = authorization_message(&request).unwrap();
        assert_eq!(message, fixture["message"].as_str().unwrap());
        assert_eq!(
            format!("{:#x}", crate::swap::evm::personal_hash(message.as_bytes())),
            fixture["personalHash"].as_str().unwrap()
        );
    }
    #[test]
    fn only_exact_saved_vault_exit_authority_is_signed_once() {
        let (row, verified, request) = fixture();
        let op = EarnVaultReturnAuthorizationV3::from_verified(
            row,
            verified,
            request.to_string(),
            vec![0; 32],
        )
        .unwrap();
        let hash = op.review_hash().unwrap();
        assert!(op.sign().is_err());
        assert!(op.approve("other".into()).is_err());
        op.approve(hash).unwrap();
        let signed: Value = serde_json::from_str(&op.sign().unwrap()).unwrap();
        let payload = signed["message"].as_str().unwrap();
        assert!(payload.starts_with("Gizu Earn vault return v3\n"));
        let sig = hex::decode(signed["signature"].as_str().unwrap()).unwrap();
        let digest = crate::swap::evm::personal_hash(payload.as_bytes());
        let owner = crate::swap::evm::recover(
            digest,
            sig[..32].try_into().unwrap(),
            sig[32..64].try_into().unwrap(),
            sig[64] - 27,
        )
        .unwrap();
        assert_eq!(
            owner.to_string().to_lowercase(),
            request["owner"].as_str().unwrap().to_lowercase()
        );
        assert!(op.sign().is_err());
    }
    #[test]
    fn auth_rejects_other_roles_vaults_expiry_and_unbounded_messages() {
        for field in [
            "owner",
            "confidentialAccount",
            "vault",
            "exitTransactionHash",
            "deadline",
            "assetsAtoms",
            "maxProviderFeeBps",
            "message",
        ] {
            let (row, verified, mut request) = fixture();
            request[field] = if field == "maxProviderFeeBps" {
                json!(101)
            } else if field == "assetsAtoms" {
                json!("0")
            } else {
                json!("other")
            };
            assert!(
                EarnVaultReturnAuthorizationV3::from_verified(
                    row,
                    verified,
                    request.to_string(),
                    vec![0; 32]
                )
                .is_err(),
                "accepted {field}"
            );
        }
    }
}
