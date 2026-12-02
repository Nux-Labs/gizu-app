//! Native-only guarded ERC-4626 signing. Runtime policy and saved financial terms
//! come from the authenticated native journal, never directly from an API/Expo call.

use crate::{
    SignerError, address,
    earn_execution::{EarnExecutionCall, NativeSignedEarnTransaction},
    earn_vault::{now_ms, resolve_sealed_earn_vault, validate_saved_earn_vault},
};
use alloy_consensus::{SignableTransaction, TxEip1559};
use alloy_primitives::{Address, B256, Signature, TxKind, U256, hex, keccak256};
use bip39::{Language, Mnemonic};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;
type Result<T> = std::result::Result<T, SignerError>;
pub(crate) fn require(valid: bool) -> Result<()> {
    if valid {
        Ok(())
    } else {
        Err(SignerError::InvalidInput)
    }
}
pub(crate) fn decimal(v: &str) -> Result<U256> {
    require(
        !v.is_empty()
            && v.len() <= 78
            && (v == "0" || !v.starts_with('0'))
            && v.bytes().all(|b| b.is_ascii_digit()),
    )?;
    U256::from_str_radix(v, 10).map_err(|_| SignerError::InvalidInput)
}
pub(crate) fn addr(v: &str) -> Result<Address> {
    require(v.len() == 42 && v.starts_with("0x"))?;
    let a: Address = v.parse().map_err(|_| SignerError::InvalidInput)?;
    require(a != Address::ZERO)?;
    Ok(a)
}
pub(crate) fn hash(v: &str) -> Result<B256> {
    require(v.len() == 66 && v.starts_with("0x"))?;
    let h: B256 = v.parse().map_err(|_| SignerError::InvalidInput)?;
    require(h != B256::ZERO && h != keccak256([]))?;
    Ok(h)
}
pub(crate) fn parse<T: for<'a> Deserialize<'a>>(v: &str, limit: usize) -> Result<T> {
    require(v.len() <= limit)?;
    serde_json::from_str(v).map_err(|_| SignerError::InvalidInput)
}

/// Trusted compiled native policy, never installed by signed registry or backend.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Runtime {
    execution_policy_id: String,
    chain_id: u64,
    family: String,
    router: String,
    token_code_hash: String,
    router_code_hash: String,
    zero_reset: bool,
}
/// Native loads these fixed financial limits from its encrypted reviewed child.
/// All unused action-specific amount fields must be the canonical string "0".
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Terms {
    operation_id: String,
    revision: u64,
    action: String,
    assets_atoms: String,
    shares_atoms: String,
    minimum_shares_atoms: String,
    maximum_shares_atoms: String,
    minimum_assets_atoms: String,
    nonce: u64,
    gas_limits: Vec<u64>,
    max_fee_per_gas_wei: String,
    priority_fee_per_gas_wei: String,
    maximum_gas_cost_wei: String,
    withdrawal_reserve_wei: String,
    expires_at_ms: u64,
}
/// Pinned native RPC state. Morpho capacity must come from its liquidity/gate
/// adapter; standard ERC-4626 zero max is never replaced by the share balance.
#[derive(Clone, Serialize, uniffi::Record)]
pub struct EarnGuardedVaultState {
    pub chain_id: u64,
    pub owner: String,
    pub nonce: u64,
    pub observed_at_ms: u64,
    pub block_number: u64,
    pub block_hash: String,
    pub parent_hash: String,
    pub native_balance_wei: String,
    pub base_fee_wei: String,
    pub asset_balance_atoms: String,
    pub shares_atoms: String,
    pub allowance_atoms: String,
    pub preview_atoms: String,
    pub deposit_capacity_assets: String,
    pub withdraw_capacity_assets: String,
    pub redeem_capacity_shares: String,
    pub vault_asset: String,
    pub token_decimals: u32,
    pub share_decimals: u32,
    pub sender_code: String,
    pub token_code_hash: String,
    pub vault_code_hash: String,
    pub router_code_hash: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReturnScope {
    vault: Value,
    wallet_generation: String,
    intent_id: String,
    cycle_index: u64,
    investment_slot: u64,
    exit_transaction_hash: String,
    exit_block_hash: String,
    source_owner: String,
    received_assets_atoms: String,
    transfer_atoms: String,
    asset_fee_atoms: String,
    maximum_asset_fee_atoms: String,
    minimum_private_credit_atoms: String,
    original_nonce: String,
    private_asset_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    transfer_transport: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    maximum_gas_fee_usdc_atoms: Option<String>,
}
struct Prepared {
    baseline: EarnGuardedVaultState,
    calls: Vec<TxEip1559>,
    allowances: Vec<U256>,
    hash: String,
    review: String,
    next: usize,
    approved: bool,
    sponsored: bool,
}
struct State {
    seed: Option<Zeroizing<[u8; 64]>>,
    row: Value,
    runtime: Runtime,
    terms: Terms,
    owner: String,
    started: Instant,
    lifetime: Duration,
    prepared: Option<Prepared>,
    return_scope: Option<Value>,
}
impl State {
    fn live(&mut self) -> Result<()> {
        if now_ms()? >= self.terms.expires_at_ms || self.started.elapsed() >= self.lifetime {
            self.seed = None;
            return Err(SignerError::Expired);
        }
        require(self.seed.is_some())
    }
    fn amount(&self) -> Result<U256> {
        decimal(
            if matches!(self.terms.action.as_str(), "deposit" | "private-return") {
                &self.terms.assets_atoms
            } else if self.terms.action == "withdraw" {
                &self.terms.maximum_shares_atoms
            } else {
                &self.terms.shares_atoms
            },
        )
    }
    fn observed(&self, s: &EarnGuardedVaultState, nonce: u64, sponsored: bool) -> Result<()> {
        // Base charges an additional L1 data fee which plain EIP-1559 cannot cap.
        // An independently bounded sponsored transport is required for this chain.
        if !sponsored {
            require(self.runtime.chain_id != 8453)?;
        }
        let clock = now_ms()?;
        let d = &self.row["descriptor"];
        let asset = &d["asset"];
        require(
            s.chain_id == self.runtime.chain_id
                && addr(&s.owner)? == addr(&self.owner)?
                && (sponsored || s.nonce == nonce)
                && s.observed_at_ms <= clock
                && clock - s.observed_at_ms <= 15000
                && s.block_number > 0
                && hash(&s.block_hash)? != hash(&s.parent_hash)?
                && (sponsored || s.sender_code == "0x")
                && (self.terms.action == "private-return"
                    || (addr(&s.vault_asset)?
                        == addr(asset["address"].as_str().ok_or(SignerError::InvalidInput)?)?
                        && Some(u64::from(s.token_decimals)) == asset["decimals"].as_u64()
                        && Some(u64::from(s.share_decimals)) == d["shareDecimals"].as_u64()
                        && hash(&s.token_code_hash)? == hash(&self.runtime.token_code_hash)?
                        && hash(&s.router_code_hash)? == hash(&self.runtime.router_code_hash)?))
                && Some(u64::from(s.token_decimals)) == asset["decimals"].as_u64()
                && hash(&s.token_code_hash)? == hash(&self.runtime.token_code_hash)?,
        )?;
        if self.terms.action != "private-return" {
            hash(&s.vault_code_hash)?;
            if let Some(expected) = d["runtime"]["codeHash"].as_str() {
                require(hash(&s.vault_code_hash)? == hash(expected)?)?;
            }
            // Platform RPC also verifies any release-signed proxy implementation
            // slot/address/hash at the same canonical block before supplying state.
        }
        let p = &self.terms;
        let fee = decimal(&p.max_fee_per_gas_wei)?;
        let priority = decimal(&p.priority_fee_per_gas_wei)?;
        if !sponsored {
            require(
                decimal(&s.base_fee_wei)?
                    .checked_add(priority)
                    .is_some_and(|n| n <= fee),
            )?;
        }
        let preview = decimal(&s.preview_atoms)?;
        match p.action.as_str() {
            "private-return" => {
                require(decimal(&s.asset_balance_atoms)? >= decimal(&p.assets_atoms)?)
            }
            "deposit" => require(
                decimal(&s.asset_balance_atoms)? >= decimal(&p.assets_atoms)?
                    && decimal(&s.deposit_capacity_assets)? >= decimal(&p.assets_atoms)?
                    && preview >= decimal(&p.minimum_shares_atoms)?,
            ),
            "withdraw" => require(
                decimal(&s.withdraw_capacity_assets)? >= decimal(&p.assets_atoms)?
                    && preview > U256::ZERO
                    && preview <= decimal(&p.maximum_shares_atoms)?
                    && decimal(&s.shares_atoms)? >= decimal(&p.maximum_shares_atoms)?,
            ),
            "redeem" => require(
                decimal(&s.shares_atoms)? >= decimal(&p.shares_atoms)?
                    && decimal(&s.redeem_capacity_shares)? >= decimal(&p.shares_atoms)?
                    && preview >= decimal(&p.minimum_assets_atoms)?
                    && preview <= decimal(&s.withdraw_capacity_assets)?,
            ),
            _ => Err(SignerError::InvalidInput),
        }
    }
    fn cost(&self, s: &EarnGuardedVaultState, calls: &[TxEip1559]) -> Result<()> {
        let cost = calls.iter().try_fold(U256::ZERO, |total, tx| {
            total
                .checked_add(
                    U256::from(tx.gas_limit)
                        .checked_mul(U256::from(tx.max_fee_per_gas))
                        .ok_or(SignerError::InvalidInput)?,
                )
                .ok_or(SignerError::InvalidInput)
        })?;
        require(
            cost <= decimal(&self.terms.maximum_gas_cost_wei)?
                && decimal(&s.native_balance_wei)?
                    >= cost
                        .checked_add(decimal(&self.terms.withdrawal_reserve_wei)?)
                        .ok_or(SignerError::InvalidInput)?,
        )
    }
}
#[derive(uniffi::Object)]
pub struct EarnGuardedVaultOperationV3 {
    state: Mutex<State>,
}
#[uniffi::export]
impl EarnGuardedVaultOperationV3 {
    /// Runtime and proposal are trusted native inputs. Native also checks the
    /// latest start admission before reserving a new deposit; sealed exits remain readable.
    #[uniffi::constructor]
    pub fn new(
        registry_json: String,
        saved_row_json: String,
        runtime_json: String,
        proposal_json: String,
        entropy: Vec<u8>,
    ) -> Result<Arc<Self>> {
        let entropy = Zeroizing::new(entropy);
        validate_saved_earn_vault(saved_row_json.clone())?;
        let row: Value = parse(&saved_row_json, 1_048_576)?;
        let verified: Value = parse(
            &resolve_sealed_earn_vault(registry_json, row["vaultRef"].to_string())?,
            8192,
        )?;
        Self::from_verified(row, verified, runtime_json, proposal_json, entropy.to_vec())
    }
    /// Authenticated quote and canonical receipt scope are loaded by native
    /// gateway/RPC, then checked against the encrypted parent before construction.
    #[uniffi::constructor]
    pub fn new_return(
        registry_json: String,
        saved_row_json: String,
        runtime_json: String,
        proposal_json: String,
        authenticated_scope_json: String,
        authenticated_quote: crate::NativeEarnQuoteBinding,
        entropy: Vec<u8>,
    ) -> Result<Arc<Self>> {
        let entropy = Zeroizing::new(entropy);
        validate_saved_earn_vault(saved_row_json.clone())?;
        let row: Value = parse(&saved_row_json, 1_048_576)?;
        let verified: Value = parse(
            &resolve_sealed_earn_vault(registry_json, row["vaultRef"].to_string())?,
            8192,
        )?;
        let scope: Value = parse(&authenticated_scope_json, 16384)?;
        Self::build(
            row,
            verified,
            runtime_json,
            proposal_json,
            entropy.to_vec(),
            Some((scope, authenticated_quote)),
        )
    }
    pub fn owner(&self) -> Result<String> {
        Ok(self
            .state
            .lock()
            .map_err(|_| SignerError::CryptoFailed)?
            .owner
            .clone())
    }
    pub fn prepare(&self, observed: EarnGuardedVaultState) -> Result<String> {
        self.prepare_mode(observed, false)
    }
    pub fn prepared_calls(&self) -> Result<Vec<EarnExecutionCall>> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        s.prepared
            .as_ref()
            .ok_or(SignerError::InvalidInput)?
            .calls
            .iter()
            .map(|tx| {
                Ok(EarnExecutionCall {
                    to: match tx.to {
                        TxKind::Call(a) => a.to_checksum(None),
                        _ => return Err(SignerError::InvalidInput),
                    },
                    data: hex::encode_prefixed(&tx.input),
                    value_wei: tx.value.to_string(),
                    nonce: tx.nonce,
                    gas_limit: tx.gas_limit,
                    max_fee_per_gas_wei: tx.max_fee_per_gas.to_string(),
                    priority_fee_per_gas_wei: tx.max_priority_fee_per_gas.to_string(),
                })
            })
            .collect()
    }
    pub fn review_hash(&self) -> Result<String> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        Ok(s.prepared
            .as_ref()
            .ok_or(SignerError::InvalidInput)?
            .hash
            .clone())
    }
    pub fn review_text(&self) -> Result<String> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        Ok(s.prepared
            .as_ref()
            .ok_or(SignerError::InvalidInput)?
            .review
            .clone())
    }
    /// Native-only: either an exact passkey review or an existing verified journey
    /// grant must validate these exact child terms against its immutable limits
    /// and bind this hash/revision before approval. No extra child ceremony is
    /// required when the established bounded grant covers the prepared calls.
    pub fn approve(&self, revision: u64, review_hash: String) -> Result<()> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        require(revision == s.terms.revision)?;
        let p = s.prepared.as_mut().ok_or(SignerError::InvalidInput)?;
        require(!p.approved && p.hash == review_hash)?;
        p.approved = true;
        Ok(())
    }
    pub fn sign_next_with_canonical_reference(
        &self,
        revision: u64,
        current: EarnGuardedVaultState,
        reference: crate::NativeGasReference,
    ) -> Result<NativeSignedEarnTransaction> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        // An accidental pre-approval attempt has no authority to revoke. All live
        // signing validation failures revoke the in-memory seed.
        let p = s.prepared.as_ref().ok_or(SignerError::InvalidInput)?;
        require(!p.sponsored && p.approved && p.next < p.calls.len())?;
        let checked = (|| {
            require(revision == s.terms.revision)?;
            s.observed(&current, p.calls[p.next].nonce, false)?;
            crate::gas::validate_canonical_reference(
                &reference,
                s.runtime.chain_id,
                p.baseline.block_number,
                &p.baseline.block_hash,
                current.block_number,
                &current.block_hash,
                now_ms()?,
            )?;
            require(
                s.terms.action == "private-return"
                    || (hash(&current.vault_code_hash)? == hash(&p.baseline.vault_code_hash)?
                        && decimal(&current.allowance_atoms)? == p.allowances[p.next]),
            )?;
            s.cost(&current, &p.calls[p.next..])
        })();
        if let Err(e) = checked {
            s.seed = None;
            return Err(e);
        }
        let p = s.prepared.as_ref().ok_or(SignerError::InvalidInput)?;
        let tx = p.calls[p.next].clone();
        let review_hash = p.hash.clone();
        let step = p.next as u32;
        let key = crate::earn_distribution::earn_investment_key(
            s.seed.as_ref().ok_or(SignerError::InvalidInput)?,
            s.runtime.chain_id,
            s.row["cycleIndex"]
                .as_u64()
                .ok_or(SignerError::InvalidInput)? as u32,
            Some(
                s.row["investmentSlot"]
                    .as_u64()
                    .ok_or(SignerError::InvalidInput)? as u32,
            ),
        )?;
        let (sig, recovery) = key
            .private_key()
            .sign_prehash_recoverable(tx.signature_hash().as_ref());
        require(recovery.to_byte() <= 1)?;
        let bytes = sig.to_bytes();
        let signature = Signature::from_scalars_and_parity(
            bytes[..32]
                .try_into()
                .map_err(|_| SignerError::CryptoFailed)?,
            bytes[32..]
                .try_into()
                .map_err(|_| SignerError::CryptoFailed)?,
            recovery.is_y_odd(),
        );
        let nonce = tx.nonce;
        let signed = tx.into_signed(signature);
        let mut raw = Vec::new();
        signed.eip2718_encode(&mut raw);
        let result = NativeSignedEarnTransaction {
            raw_transaction: hex::encode_prefixed(&raw),
            transaction_hash: format!("{:#x}", keccak256(raw)),
            from: s.owner.clone(),
            nonce,
            operation_id: s.terms.operation_id.clone(),
            revision: s.terms.revision,
            step,
            review_hash,
        };
        let p = s.prepared.as_mut().ok_or(SignerError::InvalidInput)?;
        p.next += 1;
        if p.next == p.calls.len() {
            s.seed = None;
        }
        Ok(result)
    }
    pub fn invalidate(&self) {
        if let Ok(mut s) = self.state.lock() {
            s.seed = None;
        }
    }
}
pub(crate) struct GuardedSponsoredCall {
    pub(crate) to: String,
    pub(crate) data: String,
    pub(crate) value_wei: String,
}
pub(crate) struct GuardedSponsoredPlan {
    pub(crate) action: String,
    pub(crate) underlying_token: String,
    pub(crate) assets_atoms: String,
    pub(crate) calls: Vec<GuardedSponsoredCall>,
    pub(crate) review: String,
    pub(crate) bound_scope: String,
    pub(crate) owner: String,
    pub(crate) chain_id: u64,
    pub(crate) operation_id: String,
    pub(crate) revision: u64,
    pub(crate) expires_at_ms: u64,
}
impl EarnGuardedVaultOperationV3 {
    /// Same release-verified identity and action reconstruction; sponsor authority
    /// independently validates delegation/EntryPoint nonces, code, gas token and
    /// a hard on-chain allowance cap. This never enables EOA signing.
    pub(crate) fn prepare_sponsored(
        &self,
        observed: EarnGuardedVaultState,
    ) -> Result<GuardedSponsoredPlan> {
        let review = self.prepare_mode(observed, true)?;
        let s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        let p = s.prepared.as_ref().ok_or(SignerError::InvalidInput)?;
        let calls = p
            .calls
            .iter()
            .map(|tx| {
                Ok(GuardedSponsoredCall {
                    to: match tx.to {
                        TxKind::Call(a) => a.to_checksum(None),
                        _ => return Err(SignerError::InvalidInput),
                    },
                    data: hex::encode_prefixed(&tx.input),
                    value_wei: tx.value.to_string(),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(GuardedSponsoredPlan {
            action: s.terms.action.clone(),
            underlying_token: s.row["descriptor"]["asset"]["address"]
                .as_str()
                .ok_or(SignerError::InvalidInput)?
                .to_owned(),
            assets_atoms: s.terms.assets_atoms.clone(),
            calls,
            review,
            bound_scope: Self::context(&s),
            owner: s.owner.clone(),
            chain_id: s.runtime.chain_id,
            operation_id: s.terms.operation_id.clone(),
            revision: s.terms.revision,
            expires_at_ms: s.terms.expires_at_ms,
        })
    }
    pub(crate) fn sponsored_context(&self) -> Result<String> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        Ok(Self::context(&s))
    }
    fn context(s: &State) -> String {
        json!({"walletGeneration":s.row["walletGeneration"],"intentId":s.row["intentId"],"journeyId":s.row["depositJourneyId"],"vaultRef":s.row["vaultRef"],"cycleIndex":s.row["cycleIndex"],"investmentSlot":s.row["investmentSlot"],"descriptor":s.row["descriptor"],"runtime":s.runtime,"action":s.terms.action,"underlyingToken":s.row["descriptor"]["asset"]["address"],"assetsAtoms":s.terms.assets_atoms,"sharesAtoms":s.terms.shares_atoms,"minimumSharesAtoms":s.terms.minimum_shares_atoms,"maximumSharesAtoms":s.terms.maximum_shares_atoms,"minimumAssetsAtoms":s.terms.minimum_assets_atoms,"privateReturn":s.return_scope,"operationId":s.terms.operation_id,"revision":s.terms.revision,"expiresAtMs":s.terms.expires_at_ms,"owner":s.owner,"chainId":s.runtime.chain_id}).to_string()
    }
    pub(crate) fn validate_sponsored_state(
        &self,
        current: EarnGuardedVaultState,
        reference: crate::NativeGasReference,
    ) -> Result<()> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        let checked = (|| {
            let p = s.prepared.as_ref().ok_or(SignerError::InvalidInput)?;
            require(p.sponsored)?;
            s.observed(&current, s.terms.nonce, true)?;
            crate::gas::validate_canonical_reference(
                &reference,
                s.runtime.chain_id,
                p.baseline.block_number,
                &p.baseline.block_hash,
                current.block_number,
                &current.block_hash,
                now_ms()?,
            )?;
            if s.terms.action != "private-return" {
                require(
                    hash(&current.vault_code_hash)? == hash(&p.baseline.vault_code_hash)?
                        && decimal(&current.allowance_atoms)?
                            == decimal(&p.baseline.allowance_atoms)?,
                )?;
            }
            Ok(())
        })();
        if checked.is_err() {
            s.seed = None;
        }
        checked
    }
    fn prepare_mode(&self, observed: EarnGuardedVaultState, sponsored: bool) -> Result<String> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        require(s.prepared.is_none())?;
        s.observed(&observed, s.terms.nonce, sponsored)?;
        let p = &s.terms;
        let amount = s.amount()?;
        let allowance = decimal(&observed.allowance_atoms)?;
        let mut calls = Vec::new();
        let mut allowances = Vec::new();
        let mut expected = allowance;
        let spender = addr(&s.runtime.router)?;
        let vault = addr(
            s.row["descriptor"]["address"]
                .as_str()
                .ok_or(SignerError::InvalidInput)?,
        )?;
        let owner = addr(&s.owner)?;
        let token = if matches!(p.action.as_str(), "deposit" | "private-return") {
            addr(
                s.row["descriptor"]["asset"]["address"]
                    .as_str()
                    .ok_or(SignerError::InvalidInput)?,
            )?
        } else {
            vault
        };
        let mut append = |to: Address, data: Vec<u8>, before: U256| -> Result<()> {
            let index = calls.len();
            let gas = *p.gas_limits.get(index).ok_or(SignerError::InvalidInput)?;
            let fee = u128::try_from(decimal(&p.max_fee_per_gas_wei)?)
                .map_err(|_| SignerError::InvalidInput)?;
            let priority = u128::try_from(decimal(&p.priority_fee_per_gas_wei)?)
                .map_err(|_| SignerError::InvalidInput)?;
            calls.push(TxEip1559 {
                chain_id: s.runtime.chain_id,
                nonce: p
                    .nonce
                    .checked_add(index as u64)
                    .ok_or(SignerError::InvalidInput)?,
                gas_limit: gas,
                max_fee_per_gas: fee,
                max_priority_fee_per_gas: priority,
                to: TxKind::Call(to),
                value: U256::ZERO,
                input: data.into(),
                access_list: Default::default(),
            });
            allowances.push(before);
            Ok(())
        };
        if p.action == "private-return" {
            let scope = s.return_scope.as_ref().ok_or(SignerError::InvalidInput)?;
            let recipient = addr(
                scope["authenticatedQuote"]["recipient"]
                    .as_str()
                    .ok_or(SignerError::InvalidInput)?,
            )?;
            let mut data = keccak256(b"transfer(address,uint256)")[..4].to_vec();
            data.extend(recipient.into_word());
            data.extend(amount.to_be_bytes::<32>());
            require(p.gas_limits.len() == 1 && p.gas_limits[0] <= 100000)?;
            append(token, data, U256::ZERO)?;
        } else {
            if allowance != amount {
                if s.runtime.zero_reset && allowance > U256::ZERO {
                    append(token, approval(spender, U256::ZERO), expected)?;
                    expected = U256::ZERO;
                }
                append(token, approval(spender, amount), expected)?;
                expected = amount;
            }
            let (signature, exact, bound) = match p.action.as_str() {
                "deposit" => (
                    "depositToVault(address,address,uint256,uint256)",
                    decimal(&p.assets_atoms)?,
                    decimal(&p.minimum_shares_atoms)?,
                ),
                "withdraw" => (
                    "withdraw(address,address,uint256,uint256)",
                    decimal(&p.assets_atoms)?,
                    decimal(&p.maximum_shares_atoms)?,
                ),
                "redeem" => (
                    "redeem(address,address,uint256,uint256)",
                    decimal(&p.shares_atoms)?,
                    decimal(&p.minimum_assets_atoms)?,
                ),
                _ => return Err(SignerError::InvalidInput),
            };
            let mut data = keccak256(signature)[..4].to_vec();
            data.extend(vault.into_word());
            data.extend(owner.into_word());
            data.extend(exact.to_be_bytes::<32>());
            data.extend(bound.to_be_bytes::<32>());
            append(spender, data, expected)?;
        }
        require(calls.len() == p.gas_limits.len())?;
        for call in &calls[..calls.len() - 1] {
            require(call.gas_limit <= 100000)?;
        }
        if !sponsored {
            s.cost(&observed, &calls)?;
        }
        let review=json!({"domain":"gizu:earn-guarded-vault:v3","sponsored":sponsored,"walletGeneration":s.row["walletGeneration"],"intentId":s.row["intentId"],"vault":s.row["vaultRef"],"descriptor":s.row["descriptor"],"cycleIndex":s.row["cycleIndex"],"slot":s.row["investmentSlot"],"owner":s.owner,"runtime":s.runtime,"terms":s.terms,"observed":observed,"privateReturn":s.return_scope,"calls":calls.iter().map(call_json).collect::<Vec<_>>()}).to_string();
        let digest = format!("{:#x}", keccak256(&review));
        s.prepared = Some(Prepared {
            baseline: observed,
            calls,
            allowances,
            hash: digest,
            review: review.clone(),
            next: 0,
            approved: false,
            sponsored,
        });
        Ok(review)
    }
    fn from_verified(
        row: Value,
        verified: Value,
        runtime_json: String,
        proposal_json: String,
        entropy: Vec<u8>,
    ) -> Result<Arc<Self>> {
        Self::build(row, verified, runtime_json, proposal_json, entropy, None)
    }
    fn build(
        row: Value,
        verified: Value,
        runtime_json: String,
        proposal_json: String,
        entropy: Vec<u8>,
        return_data: Option<(Value, crate::NativeEarnQuoteBinding)>,
    ) -> Result<Arc<Self>> {
        let entropy = Zeroizing::new(entropy);
        validate_saved_earn_vault(row.to_string())?;
        let runtime: Runtime = parse(&runtime_json, 8192)?;
        let terms: Terms = parse(&proposal_json, 65536)?;
        let d = &row["descriptor"];
        require(
            entropy.len() == 32
                && verified["descriptor"] == *d
                && verified["policy"] == row["executionPolicy"]
                && verified["bodyHash"] == row["registryBodyHash"]
                && d["executionPolicyId"] == runtime.execution_policy_id
                && d["chainId"] == runtime.chain_id
                && d["family"] == runtime.family,
        )?;
        addr(&runtime.router)?;
        hash(&runtime.router_code_hash)?;
        hash(&runtime.token_code_hash)?;
        require(
            addr(d["address"].as_str().ok_or(SignerError::InvalidInput)?)?
                != addr(&runtime.router)?
                && addr(
                    d["asset"]["address"]
                        .as_str()
                        .ok_or(SignerError::InvalidInput)?,
                )? != addr(&runtime.router)?,
        )?;
        let now = now_ms()?;
        require(
            terms.expires_at_ms > now
                && terms.expires_at_ms - now <= 600000
                && terms.revision > 0
                && (1..=128).contains(&terms.operation_id.len())
                && terms
                    .operation_id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_:".contains(&b))
                && terms.nonce <= u64::MAX - 3
                && (1..=3).contains(&terms.gas_limits.len())
                && terms
                    .gas_limits
                    .iter()
                    .all(|g| (21000..=3_000_000).contains(g)),
        )?;
        let a = decimal(&terms.assets_atoms)?;
        let sh = decimal(&terms.shares_atoms)?;
        let min_sh = decimal(&terms.minimum_shares_atoms)?;
        let max_sh = decimal(&terms.maximum_shares_atoms)?;
        let min_a = decimal(&terms.minimum_assets_atoms)?;
        require(match terms.action.as_str() {
            "private-return" => {
                return_data.is_some()
                    && a > U256::ZERO
                    && sh == U256::ZERO
                    && min_sh == U256::ZERO
                    && max_sh == U256::ZERO
                    && min_a == U256::ZERO
            }
            "deposit" => {
                a > U256::ZERO
                    && min_sh > U256::ZERO
                    && sh == U256::ZERO
                    && max_sh == U256::ZERO
                    && min_a == U256::ZERO
            }
            "withdraw" => {
                a > U256::ZERO
                    && max_sh > U256::ZERO
                    && sh == U256::ZERO
                    && min_sh == U256::ZERO
                    && min_a == U256::ZERO
            }
            "redeem" => {
                sh > U256::ZERO
                    && min_a > U256::ZERO
                    && a == U256::ZERO
                    && min_sh == U256::ZERO
                    && max_sh == U256::ZERO
            }
            _ => false,
        })?;
        require(
            row["executionPolicy"]["actions"]
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == &terms.action)),
        )?;
        require(
            decimal(&terms.max_fee_per_gas_wei)? > U256::ZERO
                && decimal(&terms.priority_fee_per_gas_wei)?
                    <= decimal(&terms.max_fee_per_gas_wei)?
                && decimal(&terms.maximum_gas_cost_wei)? > U256::ZERO,
        )?;
        decimal(&terms.withdrawal_reserve_wei)?;
        let mnemonic = Mnemonic::from_entropy_in(Language::English, &entropy)
            .map_err(|_| SignerError::CryptoFailed)?;
        let seed = Zeroizing::new(mnemonic.to_seed(""));
        drop(mnemonic);
        drop(entropy);
        let key = crate::earn_distribution::earn_investment_key(
            &seed,
            runtime.chain_id,
            row["cycleIndex"]
                .as_u64()
                .ok_or(SignerError::InvalidInput)? as u32,
            Some(
                row["investmentSlot"]
                    .as_u64()
                    .ok_or(SignerError::InvalidInput)? as u32,
            ),
        )?;
        let owner = address(key.private_key().verifying_key());
        let return_scope = if let Some((scope, q)) = return_data {
            require(terms.action == "private-return")?;
            let scope: ReturnScope =
                serde_json::from_value(scope).map_err(|_| SignerError::InvalidInput)?;
            let confidential = address(
                crate::roles::derive_key(&seed, 2)?
                    .private_key()
                    .verifying_key(),
            );
            match (&scope.transfer_transport, &scope.maximum_gas_fee_usdc_atoms) {
                (None, None) => (),
                (Some(mode), Some(cap)) => require(
                    mode == "entrypoint-v0.8"
                        && runtime.chain_id == 8453
                        && decimal(cap)? > U256::ZERO,
                )?,
                _ => return Err(SignerError::InvalidInput),
            }
            hash(&scope.exit_transaction_hash)?;
            hash(&scope.exit_block_hash)?;
            hash(&q.authenticated_body_hash)?;
            require(
                scope.vault == row["vaultRef"]
                    && scope.wallet_generation == row["walletGeneration"]
                    && scope.intent_id == row["intentId"]
                    && Some(scope.cycle_index) == row["cycleIndex"].as_u64()
                    && Some(scope.investment_slot) == row["investmentSlot"].as_u64()
                    && addr(&scope.source_owner)? == addr(&owner)?
                    && decimal(&scope.original_nonce)? == U256::from(terms.nonce)
                    && scope.private_asset_id == crate::swap::pins::PRIVATE_USDC_ASSET
                    && scope.transfer_atoms == terms.assets_atoms
                    && decimal(&scope.minimum_private_credit_atoms)? > U256::ZERO,
            )?;
            let received = decimal(&scope.received_assets_atoms)?;
            let transfer = decimal(&scope.transfer_atoms)?;
            let fee = decimal(&scope.asset_fee_atoms)?;
            let maximum = decimal(&scope.maximum_asset_fee_atoms)?;
            // Only a Base-USDC return may retain a USDC sponsor reserve from
            // these proceeds. Other underlyings fund gas independently; their
            // atoms never share this conservation equation with a USDC cap.
            let gas_reserve = if scope.transfer_transport.is_some()
                && addr(&q.token)?
                    == crate::swap::pins::funding_source(8453)
                        .ok_or(SignerError::InvalidInput)?
                        .usdc
            {
                decimal(
                    scope
                        .maximum_gas_fee_usdc_atoms
                        .as_deref()
                        .ok_or(SignerError::InvalidInput)?,
                )?
            } else {
                U256::ZERO
            };
            let retained_limit = maximum
                .checked_add(gas_reserve)
                .ok_or(SignerError::InvalidInput)?;
            require(
                fee <= maximum
                    && transfer.checked_add(fee).is_some_and(|n| n <= received)
                    && received
                        .checked_sub(transfer)
                        .is_some_and(|n| n <= retained_limit)
                    && (scope.transfer_transport.is_none()
                        || received
                            .checked_sub(transfer)
                            .and_then(|n| n.checked_sub(fee))
                            .is_some_and(|n| n <= gas_reserve)),
            )?;
            require(
                q.operation_id == terms.operation_id
                    && q.revision == terms.revision
                    && (1..=128).contains(&q.quote_id.len())
                    && q.chain_id == runtime.chain_id
                    && addr(&q.token)?
                        == addr(
                            row["descriptor"]["asset"]["address"]
                                .as_str()
                                .ok_or(SignerError::InvalidInput)?,
                        )?
                    && q.amount_atoms == terms.assets_atoms
                    && addr(&q.confidential_account)? == addr(&confidential)?
                    && addr(&q.refund_owner)? == addr(&owner)?
                    && addr(&q.recipient)? != addr(&owner)?
                    && !addr(&q.recipient)?.as_slice()[..18].iter().all(|b| *b == 0)
                    && q.expires_at
                        .checked_mul(1000)
                        .is_some_and(|n| n >= terms.expires_at_ms && n <= now + 600000),
            )?;
            Some(
                json!({"scope":scope,"authenticatedQuote":{"operationId":q.operation_id,"revision":q.revision,"quoteId":q.quote_id,"chainId":q.chain_id,"token":q.token,"recipient":q.recipient,"amountAtoms":q.amount_atoms,"confidentialAccount":q.confidential_account,"refundOwner":q.refund_owner,"expiresAt":q.expires_at,"authenticatedBodyHash":q.authenticated_body_hash,"feePolicy":q.fee_policy}}),
            )
        } else {
            require(terms.action != "private-return")?;
            None
        };

        let lifetime = Duration::from_millis(terms.expires_at_ms - now);
        Ok(Arc::new(Self {
            state: Mutex::new(State {
                seed: Some(seed),
                row,
                runtime,
                terms,
                owner,
                started: Instant::now(),
                lifetime,
                prepared: None,
                return_scope,
            }),
        }))
    }
}
fn approval(spender: Address, amount: U256) -> Vec<u8> {
    let mut data = keccak256(b"approve(address,uint256)")[..4].to_vec();
    data.extend(spender.into_word());
    data.extend(amount.to_be_bytes::<32>());
    data
}
fn call_json(tx: &TxEip1559) -> Value {
    json!({"chainId":tx.chain_id,"to":match tx.to{TxKind::Call(a)=>a.to_checksum(None),_=>String::new()},"data":hex::encode_prefixed(&tx.input),"valueWei":tx.value.to_string(),"nonce":tx.nonce,"gasLimit":tx.gas_limit,"maxFeePerGasWei":tx.max_fee_per_gas.to_string(),"priorityFeePerGasWei":tx.max_priority_fee_per_gas.to_string()})
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) fn fixture(
        chain: u64,
        action: &str,
        allowance: &str,
        zero_reset: bool,
    ) -> (Arc<EarnGuardedVaultOperationV3>, EarnGuardedVaultState) {
        let mut row: Value =
            serde_json::from_str(include_str!("../../ios/Tests/Fixtures/vault-cycle-v3.json"))
                .unwrap();
        row["chainId"] = json!(chain);
        row["descriptor"]["chainId"] = json!(chain);
        let id = format!("eip155:{chain}:0x1111111111111111111111111111111111111111");
        row["descriptor"]["vaultId"] = json!(id);
        row["vaultRef"]["vaultId"] = json!(id);
        row["executionPolicy"]["chainId"] = json!(chain);
        row["descriptor"]["family"] = json!("erc4626");
        let mut descriptor = row["descriptor"].clone();
        descriptor.as_object_mut().unwrap().remove("descriptorHash");
        let hash = format!("{:#x}", keccak256(descriptor.to_string()));
        row["descriptor"]["descriptorHash"] = json!(hash);
        row["vaultRef"]["descriptorHash"] = json!(hash);
        row["intentId"] = json!(format!("earn-v3:fixture-generation:{id}:5"));
        row["executionPolicy"]["actions"] = json!([
            "deposit",
            "withdraw",
            "redeem",
            "private-payout",
            "private-return",
            "gas-bootstrap"
        ]);
        let verified = json!({"descriptor":row["descriptor"],"policy":row["executionPolicy"],"bodyHash":row["registryBodyHash"],"validUntilMs":now_ms().unwrap()+600000});
        let runtime = json!({"executionPolicyId":"base-erc4626","chainId":chain,"family":"erc4626","router":"0x4444444444444444444444444444444444444444","tokenCodeHash":format!("0x{}","a".repeat(64)),"routerCodeHash":format!("0x{}","b".repeat(64)),"zeroReset":zero_reset});
        let terms = json!({"operationId":"child_1","revision":1,"action":action,"assetsAtoms":if action=="redeem" {"0"} else {"1000000"},"sharesAtoms":if action=="redeem" {"1000000000000000000"} else {"0"},"minimumSharesAtoms":if action=="deposit" {"990000000000000000"} else {"0"},"maximumSharesAtoms":if action=="withdraw" {"1010000000000000000"} else {"0"},"minimumAssetsAtoms":if action=="redeem" {"990000"} else {"0"},"nonce":7,"gasLimits":if zero_reset && allowance!="0" {vec![50000,50000,200000]} else if allowance=="0" {vec![50000,200000]} else {vec![200000]},"maxFeePerGasWei":"2000000000","priorityFeePerGasWei":"1000000000","maximumGasCostWei":"600000000000000","withdrawalReserveWei":"100000000000000","expiresAtMs":now_ms().unwrap()+45000});
        let op = EarnGuardedVaultOperationV3::from_verified(
            row,
            verified,
            runtime.to_string(),
            terms.to_string(),
            vec![0; 32],
        )
        .unwrap();
        let state = EarnGuardedVaultState {
            chain_id: chain,
            owner: op.owner().unwrap(),
            nonce: 7,
            observed_at_ms: now_ms().unwrap(),
            block_number: 100,
            block_hash: format!("0x{}", "1".repeat(64)),
            parent_hash: format!("0x{}", "2".repeat(64)),
            native_balance_wei: "1000000000000000000".into(),
            base_fee_wei: "1000000000".into(),
            asset_balance_atoms: "3000000".into(),
            shares_atoms: "3000000000000000000".into(),
            allowance_atoms: allowance.into(),
            preview_atoms: if action == "deposit" || action == "withdraw" {
                "1000000000000000000"
            } else {
                "1000000"
            }
            .into(),
            deposit_capacity_assets: "10000000".into(),
            withdraw_capacity_assets: "3000000".into(),
            redeem_capacity_shares: "3000000000000000000".into(),
            vault_asset: "0x3333333333333333333333333333333333333333".into(),
            token_decimals: 6,
            share_decimals: 18,
            sender_code: "0x".into(),
            token_code_hash: format!("0x{}", "a".repeat(64)),
            vault_code_hash: format!("0x{}", "c".repeat(64)),
            router_code_hash: format!("0x{}", "b".repeat(64)),
        };
        (op, state)
    }
    fn reference(s: &EarnGuardedVaultState) -> crate::NativeGasReference {
        crate::NativeGasReference {
            chain_id: s.chain_id,
            reviewed_block_number: 100,
            canonical_reviewed_block_hash: format!("0x{}", "1".repeat(64)),
            current_block_number: s.block_number,
            current_block_hash: s.block_hash.clone(),
            observed_at_ms: now_ms().unwrap(),
        }
    }
    #[test]
    fn six_chains_use_existing_derivation_and_locally_bounded_router_calls() {
        for chain in crate::earn_vault::CHAIN_IDS {
            for action in ["deposit", "withdraw", "redeem"] {
                let (op, state) = fixture(chain, action, "0", false);
                if chain == 8453 {
                    assert!(op.prepare(state.clone()).is_err());
                    continue;
                }
                let review = op.prepare(state.clone()).unwrap();
                let calls = op.prepared_calls().unwrap();
                assert_eq!(calls.len(), 2);
                assert_eq!(
                    calls[0].to.to_lowercase(),
                    if action == "deposit" {
                        "0x3333333333333333333333333333333333333333"
                    } else {
                        "0x1111111111111111111111111111111111111111"
                    }
                );
                assert!(calls[0].data.starts_with("0x095ea7b3"));
                let sig = match action {
                    "deposit" => "depositToVault(address,address,uint256,uint256)",
                    "withdraw" => "withdraw(address,address,uint256,uint256)",
                    _ => "redeem(address,address,uint256,uint256)",
                };
                assert_eq!(&calls[1].data[2..10], hex::encode(&keccak256(sig)[..4]));
                assert!(
                    op.sign_next_with_canonical_reference(1, state.clone(), reference(&state))
                        .is_err()
                );
                op.approve(1, op.review_hash().unwrap()).unwrap();
                let signed = op
                    .sign_next_with_canonical_reference(1, state.clone(), reference(&state))
                    .unwrap();
                assert_eq!(signed.nonce, 7);
                assert_eq!(signed.from.to_lowercase(), state.owner.to_lowercase());
                assert!(
                    review.contains("minimumSharesAtoms") && review.contains("walletGeneration")
                );
                let mut after = state.clone();
                after.nonce = 8;
                after.allowance_atoms = if action == "deposit" {
                    "1000000"
                } else if action == "withdraw" {
                    "1010000000000000000"
                } else {
                    "1000000000000000000"
                }
                .into();
                let final_signed = op
                    .sign_next_with_canonical_reference(1, after.clone(), reference(&after))
                    .unwrap();
                assert_ne!(signed.transaction_hash, final_signed.transaction_hash);
                assert!(
                    op.sign_next_with_canonical_reference(1, after.clone(), reference(&after))
                        .is_err()
                );
            }
        }
    }
    #[test]
    fn sponsored_plan_reuses_guarded_calls_without_granting_eoa_or_account_one_authority() {
        for chain in [143, 8453] {
            let (op, mut state) = fixture(chain, "deposit", "0", false);
            state.sender_code = "0xef0100e6cae83bde06e4c305530e199d7217f42808555b".into();
            state.native_balance_wei = "0".into();
            let plan = op.prepare_sponsored(state.clone()).unwrap();
            assert_eq!(plan.calls.len(), 2);
            assert_eq!(plan.chain_id, chain);
            assert_eq!(plan.owner, state.owner);
            let scope: Value = serde_json::from_str(&plan.bound_scope).unwrap();
            assert_eq!(scope["walletGeneration"], "fixture-generation");
            assert_eq!(scope["investmentSlot"], 0);
            op.approve(1, op.review_hash().unwrap()).unwrap();
            assert!(
                op.sign_next_with_canonical_reference(1, state.clone(), reference(&state))
                    .is_err()
            );
            op.validate_sponsored_state(state.clone(), reference(&state))
                .unwrap();
            let mut changed = state.clone();
            changed.preview_atoms = "1".into();
            assert!(
                op.validate_sponsored_state(changed, reference(&state))
                    .is_err()
            );
        }
    }
    #[test]
    fn base_plain_eip1559_cannot_approve_an_uncapped_l1_data_fee() {
        let (op, state) = fixture(8453, "deposit", "0", false);
        assert!(op.prepare(state).is_err());
    }
    #[test]
    fn reset_approval_and_fixed_max_do_not_spend_new_shares() {
        let (op, state) = fixture(143, "redeem", "1", true);
        op.prepare(state.clone()).unwrap();
        let calls = op.prepared_calls().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(&calls[0].data[calls[0].data.len() - 64..], "0".repeat(64));
        op.approve(1, op.review_hash().unwrap()).unwrap();
        let mut current = state.clone();
        for (index, allowance) in ["1", "0", "1000000000000000000"].iter().enumerate() {
            current.nonce = 7 + index as u64;
            current.allowance_atoms = (*allowance).into();
            current.shares_atoms = "5000000000000000000".into();
            op.sign_next_with_canonical_reference(1, current.clone(), reference(&current))
                .unwrap();
        }
        assert!(
            calls[2]
                .data
                .ends_with(&format!("{:064x}", U256::from(990000)))
        );
    }
    fn return_fixture() -> (
        Value,
        Value,
        String,
        String,
        Value,
        crate::NativeEarnQuoteBinding,
        EarnGuardedVaultState,
    ) {
        return_fixture_for(143)
    }
    fn return_fixture_for(
        chain: u64,
    ) -> (
        Value,
        Value,
        String,
        String,
        Value,
        crate::NativeEarnQuoteBinding,
        EarnGuardedVaultState,
    ) {
        let (op, state) = fixture(chain, "deposit", "0", false);
        let s = op.state.lock().unwrap();
        let verified = json!({"descriptor":s.row["descriptor"],"policy":s.row["executionPolicy"],"bodyHash":s.row["registryBodyHash"]});
        let mut terms = serde_json::to_value(&s.terms).unwrap();
        terms["action"] = json!("private-return");
        terms["minimumSharesAtoms"] = json!("0");
        terms["gasLimits"] = json!([60000]);
        let c = address(
            crate::roles::derive_key(s.seed.as_ref().unwrap(), 2)
                .unwrap()
                .private_key()
                .verifying_key(),
        );
        let q = crate::NativeEarnQuoteBinding {
            operation_id: "child_1".into(),
            revision: 1,
            quote_id: "quote_1".into(),
            chain_id: state.chain_id,
            token: "0x3333333333333333333333333333333333333333".into(),
            recipient: "0x6666666666666666666666666666666666666666".into(),
            amount_atoms: "1000000".into(),
            confidential_account: c,
            refund_owner: state.owner.clone(),
            expires_at: now_ms().unwrap() / 1000 + 120,
            authenticated_body_hash: format!("0x{}", "d".repeat(64)),
            fee_policy: None,
        };
        let scope = json!({"vault":s.row["vaultRef"],"walletGeneration":s.row["walletGeneration"],"intentId":s.row["intentId"],"cycleIndex":s.row["cycleIndex"],"investmentSlot":s.row["investmentSlot"],"exitTransactionHash":format!("0x{}","e".repeat(64)),"exitBlockHash":format!("0x{}","f".repeat(64)),"sourceOwner":state.owner,"receivedAssetsAtoms":"1000001","transferAtoms":"1000000","assetFeeAtoms":"1","maximumAssetFeeAtoms":"1","minimumPrivateCreditAtoms":"990000","originalNonce":"7","privateAssetId":crate::swap::pins::PRIVATE_USDC_ASSET});
        (
            s.row.clone(),
            verified,
            serde_json::to_string(&s.runtime).unwrap(),
            terms.to_string(),
            scope,
            q,
            state,
        )
    }
    pub(crate) fn sponsored_return_fixture()
    -> (Arc<EarnGuardedVaultOperationV3>, EarnGuardedVaultState) {
        let (mut row, mut verified, runtime, terms, mut scope, mut q, mut state) =
            return_fixture_for(8453);
        let token = crate::swap::pins::funding_source(8453).unwrap();
        row["descriptor"]["asset"]["address"] = json!(token.usdc.to_string().to_lowercase());
        row["descriptor"]["asset"]["assetId"] = json!(token.origin_asset);
        row["descriptor"]
            .as_object_mut()
            .unwrap()
            .remove("descriptorHash");
        let digest = format!("{:#x}", keccak256(row["descriptor"].to_string()));
        row["descriptor"]["descriptorHash"] = json!(digest);
        row["vaultRef"]["descriptorHash"] = json!(digest);
        verified["descriptor"] = row["descriptor"].clone();
        scope["vault"] = row["vaultRef"].clone();
        scope["transferTransport"] = json!("entrypoint-v0.8");
        scope["maximumGasFeeUsdcAtoms"] = json!("5");
        q.token = token.usdc.to_string();
        state.vault_asset = q.token.clone();
        (
            EarnGuardedVaultOperationV3::build(
                row,
                verified,
                runtime,
                terms,
                vec![0; 32],
                Some((scope, q)),
            )
            .unwrap(),
            state,
        )
    }
    #[test]
    fn sponsored_usdc_return_retains_gas_without_charging_it_as_an_underlying_fee() {
        let (mut row, mut verified, runtime, terms, mut scope, mut q, _) = return_fixture_for(8453);
        let token = crate::swap::pins::funding_source(8453).unwrap();
        row["descriptor"]["asset"]["address"] = json!(token.usdc.to_string().to_lowercase());
        row["descriptor"]["asset"]["assetId"] = json!(token.origin_asset);
        row["descriptor"]
            .as_object_mut()
            .unwrap()
            .remove("descriptorHash");
        let digest = format!("{:#x}", keccak256(row["descriptor"].to_string()));
        row["descriptor"]["descriptorHash"] = json!(digest);
        row["vaultRef"]["descriptorHash"] = json!(digest);
        verified["descriptor"] = row["descriptor"].clone();
        scope["vault"] = row["vaultRef"].clone();
        q.token = token.usdc.to_string();
        scope["receivedAssetsAtoms"] = json!("1000005");
        scope["assetFeeAtoms"] = json!("0");
        scope["maximumAssetFeeAtoms"] = json!("1");
        scope["transferTransport"] = json!("entrypoint-v0.8");
        scope["maximumGasFeeUsdcAtoms"] = json!("5");
        assert!(
            EarnGuardedVaultOperationV3::build(
                row.clone(),
                verified.clone(),
                runtime.clone(),
                terms.clone(),
                vec![0; 32],
                Some((scope.clone(), q.clone()))
            )
            .is_ok()
        );
        scope["receivedAssetsAtoms"] = json!("1000006");
        assert!(
            EarnGuardedVaultOperationV3::build(
                row,
                verified,
                runtime,
                terms,
                vec![0; 32],
                Some((scope, q))
            )
            .is_err()
        );
    }

    #[test]
    fn sponsored_return_keeps_gas_token_budget_separate_from_underlying_proceeds() {
        // The fixture underlying is not Base USDC. No conversion between these
        // atom units is authorized, even when the USDC cap exceeds all proceeds.
        let (row, verified, runtime, terms, mut scope, q, _) = return_fixture_for(8453);
        scope["receivedAssetsAtoms"] = json!("1000000");
        scope["assetFeeAtoms"] = json!("0");
        scope["maximumAssetFeeAtoms"] = json!("0");
        scope["transferTransport"] = json!("entrypoint-v0.8");
        scope["maximumGasFeeUsdcAtoms"] = json!("5000000");
        assert!(
            EarnGuardedVaultOperationV3::build(
                row.clone(),
                verified.clone(),
                runtime.clone(),
                terms.clone(),
                vec![0; 32],
                Some((scope.clone(), q.clone()))
            )
            .is_ok()
        );
        scope["assetFeeAtoms"] = json!("1");
        assert!(
            EarnGuardedVaultOperationV3::build(
                row,
                verified,
                runtime,
                terms,
                vec![0; 32],
                Some((scope, q))
            )
            .is_err()
        );
    }

    #[test]
    fn scoped_return_only_signs_exact_token_transfer_at_original_nonce() {
        let (row, verified, runtime, terms, scope, q, state) = return_fixture();
        let op = EarnGuardedVaultOperationV3::build(
            row,
            verified,
            runtime,
            terms,
            vec![0; 32],
            Some((scope, q)),
        )
        .unwrap();
        let review = op.prepare(state.clone()).unwrap();
        let calls = op.prepared_calls().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].to.to_lowercase(),
            "0x3333333333333333333333333333333333333333"
        );
        assert!(calls[0].data.starts_with("0xa9059cbb"));
        assert!(
            review.contains("exitTransactionHash") && review.contains("minimumPrivateCreditAtoms")
        );
        op.approve(1, op.review_hash().unwrap()).unwrap();
        let signed = op
            .sign_next_with_canonical_reference(1, state.clone(), reference(&state))
            .unwrap();
        assert_eq!(signed.nonce, 7);
    }
    #[test]
    fn a_return_cannot_change_scope_owner_quote_nonce_or_receipt_budget() {
        for field in [
            "sourceOwner",
            "vault",
            "walletGeneration",
            "exitTransactionHash",
            "receivedAssetsAtoms",
            "originalNonce",
            "privateAssetId",
            "maximumAssetFeeAtoms",
        ] {
            let (row, verified, runtime, terms, mut scope, q, _) = return_fixture();
            scope[field] = json!(if field == "originalNonce" {
                "8"
            } else if ["receivedAssetsAtoms", "maximumAssetFeeAtoms"].contains(&field) {
                "0"
            } else {
                "substituted"
            });
            assert!(
                EarnGuardedVaultOperationV3::build(
                    row,
                    verified,
                    runtime,
                    terms,
                    vec![0; 32],
                    Some((scope, q))
                )
                .is_err(),
                "accepted {field}"
            );
        }
        for field in [
            "chain",
            "confidential",
            "recipient",
            "amount",
            "bodyHash",
            "refund",
        ] {
            let (row, verified, runtime, terms, scope, mut q, _) = return_fixture();
            match field {
                "chain" => q.chain_id = 1,
                "confidential" => q.confidential_account = q.recipient.clone(),
                "recipient" => q.recipient = q.refund_owner.clone(),
                "amount" => q.amount_atoms = "2".into(),
                "bodyHash" => q.authenticated_body_hash = "0x00".into(),
                _ => q.refund_owner = q.recipient.clone(),
            };
            assert!(
                EarnGuardedVaultOperationV3::build(
                    row,
                    verified,
                    runtime,
                    terms,
                    vec![0; 32],
                    Some((scope, q))
                )
                .is_err(),
                "accepted {field}"
            );
        }
    }
    #[test]
    fn saved_identity_terms_and_runtime_cannot_be_substituted() {
        let (op, _) = fixture(143, "deposit", "0", false);
        let s = op.state.lock().unwrap();
        let verified = json!({"descriptor":s.row["descriptor"],"policy":s.row["executionPolicy"],"bodyHash":s.row["registryBodyHash"]});
        let runtime = serde_json::to_value(&s.runtime).unwrap();
        let terms = serde_json::to_value(&s.terms).unwrap();
        for field in [
            "registryBodyHash",
            "walletGeneration",
            "intentId",
            "descriptor",
            "investmentSlot",
        ] {
            let mut row = s.row.clone();
            row[field] = json!("substituted");
            assert!(
                EarnGuardedVaultOperationV3::from_verified(
                    row,
                    verified.clone(),
                    runtime.to_string(),
                    terms.to_string(),
                    vec![0; 32]
                )
                .is_err(),
                "accepted {field}"
            );
        }
        for field in [
            "chainId",
            "family",
            "executionPolicyId",
            "routerCodeHash",
            "tokenCodeHash",
        ] {
            let mut changed = runtime.clone();
            changed[field] = json!("substituted");
            assert!(
                EarnGuardedVaultOperationV3::from_verified(
                    s.row.clone(),
                    verified.clone(),
                    changed.to_string(),
                    terms.to_string(),
                    vec![0; 32]
                )
                .is_err()
            );
        }
        for field in [
            "assetsAtoms",
            "minimumSharesAtoms",
            "nonce",
            "revision",
            "expiresAtMs",
        ] {
            let mut changed = terms.clone();
            changed[field] = if field == "revision" {
                json!(0)
            } else if ["nonce", "expiresAtMs"].contains(&field) {
                json!(u64::MAX)
            } else {
                json!("0")
            };
            assert!(
                EarnGuardedVaultOperationV3::from_verified(
                    s.row.clone(),
                    verified.clone(),
                    runtime.to_string(),
                    changed.to_string(),
                    vec![0; 32]
                )
                .is_err(),
                "accepted {field}"
            );
        }
        let mut changed = terms.clone();
        changed["data"] = json!("0x1234");
        assert!(
            EarnGuardedVaultOperationV3::from_verified(
                s.row.clone(),
                verified.clone(),
                runtime.to_string(),
                changed.to_string(),
                vec![0; 32]
            )
            .is_err()
        );
    }
    #[test]
    fn cancelled_expired_or_changed_reviews_never_sign_remaining_calls() {
        for reason in ["cancelled", "expired", "wrongRevision"] {
            let (op, state) = fixture(143, "deposit", "0", false);
            op.prepare(state.clone()).unwrap();
            assert!(op.approve(1, "substituted".into()).is_err());
            op.approve(1, op.review_hash().unwrap()).unwrap();
            match reason {
                "cancelled" => op.invalidate(),
                "expired" => op.state.lock().unwrap().terms.expires_at_ms = now_ms().unwrap() - 1,
                _ => (),
            };
            assert!(
                op.sign_next_with_canonical_reference(
                    if reason == "wrongRevision" { 2 } else { 1 },
                    state.clone(),
                    reference(&state)
                )
                .is_err()
            );
            assert!(
                op.sign_next_with_canonical_reference(1, state.clone(), reference(&state))
                    .is_err()
            );
        }
    }
    #[test]
    fn mutated_state_and_capacity_cannot_sign() {
        for field in [
            "nonce", "chain", "code", "asset", "decimals", "preview", "capacity", "reorg",
        ] {
            let (op, state) = fixture(143, "deposit", "1000000", false);
            op.prepare(state.clone()).unwrap();
            op.approve(1, op.review_hash().unwrap()).unwrap();
            let mut current = state.clone();
            let mut proof = reference(&current);
            match field {
                "nonce" => current.nonce += 1,
                "chain" => current.chain_id = 1,
                "code" => current.router_code_hash = format!("0x{}", "c".repeat(64)),
                "asset" => current.vault_asset = op.owner().unwrap(),
                "decimals" => current.token_decimals = 18,
                "preview" => current.preview_atoms = "1".into(),
                "capacity" => current.deposit_capacity_assets = "0".into(),
                _ => proof.canonical_reviewed_block_hash = format!("0x{}", "f".repeat(64)),
            };
            assert!(
                op.sign_next_with_canonical_reference(1, current, proof)
                    .is_err(),
                "accepted {field}"
            );
            assert!(
                op.sign_next_with_canonical_reference(1, state.clone(), reference(&state))
                    .is_err(),
                "kept authority after {field}"
            );
        }
    }
}
