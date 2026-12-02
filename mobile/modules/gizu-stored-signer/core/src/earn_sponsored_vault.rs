//! Sponsored execution by the registry-bound investment key. Source funding has its own authority.
use super::*;
use crate::earn_guarded::{EarnGuardedVaultOperationV3, EarnGuardedVaultState};
use crate::gas::NativeGasReference;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pins {
    chain_id: u64,
    gas_token: String,
    token_code_hash: String,
    paymaster_code_hash: String,
    entry_point_code_hash: String,
    implementation_code_hash: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FeeTerms {
    operation_id: String,
    revision: u64,
    wallet_generation: String,
    intent_id: String,
    cycle_index: u32,
    investment_slot: u32,
    maximum_fee_atoms: String,
    retained_gas_token_atoms: String,
}
struct State {
    guard: Arc<EarnGuardedVaultOperationV3>,
    owner: String,
    pins: Pins,
    terms: FeeTerms,
    scope: String,
    review: String,
    calls: Vec<Call>,
    principal: U256,
    deadline: u64,
    monotonic_deadline: Instant,
    return_nonce: Option<U256>,
    seed: Option<Zeroizing<[u8; 64]>>,
    review_hash: Option<String>,
    approved: bool,
    baseline: NativeSponsoredState,
    authorization: Option<NativeSignedEarnAuthorization>,
    prepared: Option<(UserOp, B256)>,
}
#[derive(uniffi::Object)]
pub struct SponsoredVaultOperationV3 {
    state: Mutex<State>,
}
fn check(b: bool) -> Result<(), SignerError> {
    if b {
        Ok(())
    } else {
        Err(SignerError::InvalidInput)
    }
}
/// The verified guarded return carries the provider recipient and the immutable EntryPoint lane-zero nonce.
fn verified_return_nonce(
    scope: &Value,
    token: &str,
    amount: &str,
    maximum: U256,
    calls: &[Call],
) -> Result<U256, SignerError> {
    let proof = &scope["privateReturn"]["scope"];
    let quote = &scope["privateReturn"]["authenticatedQuote"];
    check(
        proof["transferTransport"] == "entrypoint-v0.8"
            && proof["transferAtoms"] == amount
            && quote["amountAtoms"] == amount,
    )?;
    check(
        maximum
            <= dec(proof["maximumGasFeeUsdcAtoms"]
                .as_str()
                .ok_or(SignerError::InvalidInput)?)?,
    )?;
    let nonce = dec(proof["originalNonce"]
        .as_str()
        .ok_or(SignerError::InvalidInput)?)?;
    let exact = token_call(
        token,
        "transfer",
        quote["recipient"]
            .as_str()
            .ok_or(SignerError::InvalidInput)?,
        dec(amount)?,
    )?;
    check(nonce <= U256::from(u64::MAX) && calls == [exact])?;
    Ok(nonce)
}
impl State {
    fn live(&self) -> Result<(), SignerError> {
        check(
            self.seed.is_some()
                && now()? < self.deadline
                && Instant::now() < self.monotonic_deadline,
        )
    }
    fn check_observations(
        &self,
        s: &NativeSponsoredState,
        g: &EarnGuardedVaultState,
    ) -> Result<(), SignerError> {
        self.live()?;
        common_state_for(self.pins.chain_id, &self.owner, s)?;
        if let Some(nonce) = self.return_nonce {
            check(hexnum(&s.entry_point_nonce)? == nonce)?;
        }
        check(
            s.block_number == g.block_number
                && s.block_hash.eq_ignore_ascii_case(&g.block_hash)
                && s.sender_code.eq_ignore_ascii_case(&g.sender_code)
                && s.owner.eq_ignore_ascii_case(&g.owner),
        )?;
        for (actual, expected) in [
            (&s.token_code_hash, &self.pins.token_code_hash),
            (&s.paymaster_code_hash, &self.pins.paymaster_code_hash),
            (&s.entry_point_code_hash, &self.pins.entry_point_code_hash),
            (
                &s.implementation_code_hash,
                &self.pins.implementation_code_hash,
            ),
        ] {
            nonzero_hash(expected)?;
            check(actual.eq_ignore_ascii_case(expected))?;
        }
        let maximum = dec(&self.terms.maximum_fee_atoms)?;
        let required = self
            .principal
            .checked_add(maximum)
            .and_then(|v| v.checked_add(dec(&self.terms.retained_gas_token_atoms).ok()?))
            .ok_or(SignerError::InvalidInput)?;
        check(
            dec(&s.paymaster_allowance_atoms)? <= maximum
                && dec(&s.token_balance_atoms)? >= required,
        )
    }
    fn verify_calls(&self, op: &UserOp, s: &NativeSponsoredState) -> Result<(), SignerError> {
        let cap = fee_cap(op, &self.pins.gas_token)?;
        let maximum = dec(&self.terms.maximum_fee_atoms)?;
        let prior = dec(&s.paymaster_allowance_atoms)?;
        check(!cap.is_zero() && cap <= maximum && prior <= maximum)?;
        let mut decoded = decode_calls(&bytes(&op.call_data, 16384)?)?;
        if prior < cap {
            let expected = token_call(&self.pins.gas_token, "approve", PAYMASTER, maximum)?;
            check(decoded.first() == Some(&expected))?;
            decoded.remove(0);
        }
        check(decoded == self.calls)
    }
    fn sign_hash(&self, hash: B256) -> Result<Vec<u8>, SignerError> {
        let key = crate::earn_distribution::earn_investment_key(
            self.seed.as_ref().ok_or(SignerError::InvalidInput)?,
            self.pins.chain_id,
            self.terms.cycle_index,
            Some(self.terms.investment_slot),
        )?;
        check(addr(&address(key.private_key().verifying_key()))? == addr(&self.owner)?)?;
        let (sig, id) = key.private_key().sign_prehash_recoverable(hash.as_ref());
        check(id.to_byte() <= 1)?;
        let mut out = sig.to_bytes().to_vec();
        out.push(id.to_byte() + 27);
        Ok(out)
    }
    fn review(&mut self, body: String) -> Result<String, SignerError> {
        check(self.review_hash.is_none() && !self.approved)?;
        let result = format!(
            "{}\n{}\n{}\nBase USDC gas fee limit {} atoms · retained gas reserve {} atoms\n{}",
            self.review,
            self.scope,
            self.owner,
            self.terms.maximum_fee_atoms,
            self.terms.retained_gas_token_atoms,
            body
        );
        self.review_hash = Some(format!("{:#x}", keccak256(result.as_bytes())));
        Ok(result)
    }
}
#[uniffi::export]
impl SponsoredVaultOperationV3 {
    #[uniffi::constructor]
    pub fn new(
        guard: Arc<EarnGuardedVaultOperationV3>,
        runtime_json: String,
        fee_terms_json: String,
        observed: EarnGuardedVaultState,
        sponsored: NativeSponsoredState,
        entropy: Vec<u8>,
    ) -> Result<Arc<Self>, SignerError> {
        let pins: Pins = parse(&runtime_json)?;
        let terms: FeeTerms = parse(&fee_terms_json)?;
        check(
            pins.chain_id == 8453
                && addr(&pins.gas_token)?
                    == crate::swap::pins::funding_source(8453)
                        .ok_or(SignerError::InvalidInput)?
                        .usdc
                && !dec(&terms.maximum_fee_atoms)?.is_zero(),
        )?;
        let plan = guard.prepare_sponsored(observed.clone())?;
        check(guard.sponsored_context()? == plan.bound_scope)?;
        let scope: Value = parse(&plan.bound_scope)?;
        check(
            plan.chain_id == 8453
                && plan.operation_id == terms.operation_id
                && plan.revision == terms.revision
                && scope["walletGeneration"] == terms.wallet_generation
                && scope["intentId"] == terms.intent_id
                && scope["cycleIndex"] == terms.cycle_index
                && scope["investmentSlot"] == terms.investment_slot,
        )?;
        let seed = crate::roles::seed_from_entropy(entropy)?;
        let derived = crate::earn_distribution::earn_investment_key(
            &seed,
            8453,
            terms.cycle_index,
            Some(terms.investment_slot),
        )?;
        check(addr(&address(derived.private_key().verifying_key()))? == addr(&plan.owner)?)?;
        let calls = plan
            .calls
            .iter()
            .map(|c| {
                check(c.value_wei == "0")?;
                Ok(Call {
                    to: addr(&c.to)?,
                    data: bytes(&c.data, 16384)?,
                })
            })
            .collect::<Result<Vec<_>, SignerError>>()?;
        check(!calls.is_empty() && calls.len() <= 4)?;
        let action = plan.action.as_str();
        let principal = if matches!(action, "deposit" | "private-return")
            && addr(&plan.underlying_token)? == addr(&pins.gas_token)?
        {
            dec(&plan.assets_atoms)?
        } else {
            U256::ZERO
        };
        let return_nonce = if action == "private-return" {
            Some(verified_return_nonce(
                &scope,
                &plan.underlying_token,
                &plan.assets_atoms,
                dec(&terms.maximum_fee_atoms)?,
                &calls,
            )?)
        } else {
            check(matches!(action, "deposit" | "withdraw" | "redeem"))?;
            None
        };
        let remaining = plan
            .expires_at_ms
            .checked_sub(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| SignerError::Expired)?
                    .as_millis()
                    .try_into()
                    .map_err(|_| SignerError::Expired)?,
            )
            .ok_or(SignerError::Expired)?;
        let monotonic_deadline = Instant::now()
            .checked_add(Duration::from_millis(remaining))
            .ok_or(SignerError::Expired)?;

        let state = State {
            guard,
            owner: plan.owner,
            pins,
            terms,
            scope: plan.bound_scope,
            review: plan.review,
            calls,
            principal,
            deadline: plan.expires_at_ms / 1000,
            monotonic_deadline,
            return_nonce,
            seed: Some(seed),
            review_hash: None,
            approved: false,
            baseline: sponsored.clone(),
            authorization: None,
            prepared: None,
        };
        state.check_observations(&sponsored, &observed)?;
        Ok(Arc::new(Self {
            state: Mutex::new(state),
        }))
    }
    pub fn prepare_delegation(&self) -> Result<String, SignerError> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        check(s.authorization.is_none() && s.prepared.is_none() && s.baseline.sender_code == "0x")?;
        let body = format!(
            "Authorize persistent Base EIP-7702 delegation to {} · transaction nonce {}",
            IMPLEMENTATION, s.baseline.transaction_nonce
        );
        s.review(body)
    }
    pub fn review_hash(&self) -> Result<String, SignerError> {
        let s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        s.review_hash.clone().ok_or(SignerError::InvalidInput)
    }
    pub fn approve(&self, hash: String) -> Result<(), SignerError> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        check(!s.approved && s.review_hash.as_deref() == Some(&hash))?;
        s.approved = true;
        Ok(())
    }
    pub fn sign_delegation(
        &self,
        current: NativeSponsoredState,
        guarded: EarnGuardedVaultState,
        reference: NativeGasReference,
    ) -> Result<NativeSignedEarnAuthorization, SignerError> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        check(s.approved && s.prepared.is_none() && s.authorization.is_none())?;
        let result = (|| {
            check(current.sender_code == "0x")?;
            s.check_observations(&current, &guarded)?;
            continuity(&s.baseline, &current, true)?;
            s.guard.validate_sponsored_state(guarded, reference)?;
            let hash = authorization_hash(8453, current.transaction_nonce)?;
            let sig = s.sign_hash(hash)?;
            Ok(NativeSignedEarnAuthorization {
                chain_id: 8453,
                address: IMPLEMENTATION.into(),
                nonce: current.transaction_nonce,
                from: s.owner.clone(),
                r: alloy_primitives::hex::encode_prefixed(&sig[..32]),
                s: alloy_primitives::hex::encode_prefixed(&sig[32..64]),
                y_parity: u32::from(sig[64] - 27),
                signature_hash: format!("{hash:#x}"),
            })
        })();
        if let Ok(auth) = &result {
            s.authorization = Some(auth.clone());
            s.approved = false;
            s.review_hash = None;
        } else {
            s.seed = None;
        }
        result
    }
    /// Platform supplies the authenticated final paymaster response and restores any saved owner authorization.
    pub fn prepare_final(
        &self,
        user_operation: String,
        authorization: Option<NativeSignedEarnAuthorization>,
        current: NativeSponsoredState,
        guarded: EarnGuardedVaultState,
        reference: NativeGasReference,
    ) -> Result<String, SignerError> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        check(s.prepared.is_none() && s.review_hash.is_none())?;
        s.check_observations(&current, &guarded)?;
        s.guard.validate_sponsored_state(guarded, reference)?;
        let op: UserOp = parse(&user_operation)?;
        let auth = authorization.or_else(|| s.authorization.clone());
        check_user_operation(
            8453,
            &s.owner,
            hexnum(&current.entry_point_nonce)?,
            &op,
            &current,
            auth.as_ref(),
        )?;
        check(hexnum(&op.nonce)? <= U256::from(u64::MAX))?;
        s.verify_calls(&op, &current)?;
        let hash = hash_user_operation(8453, &op, true)?;
        let result = s.review(format!(
            "Sign one Base EntryPoint 0.8 vault operation · nonce {} · operation hash {hash:#x}",
            op.nonce
        ))?;
        s.baseline = current;
        s.authorization = auth;
        s.prepared = Some((op, hash));
        Ok(result)
    }
    pub fn sign(
        &self,
        current: NativeSponsoredState,
        guarded: EarnGuardedVaultState,
        reference: NativeGasReference,
    ) -> Result<NativeSignedEarnUserOperation, SignerError> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        s.live()?;
        check(s.approved && s.prepared.is_some())?;
        let result = (|| {
            let (op, hash) = s.prepared.as_ref().ok_or(SignerError::InvalidInput)?;
            s.check_observations(&current, &guarded)?;
            s.guard.validate_sponsored_state(guarded, reference)?;
            continuity(&s.baseline, &current, true)?;
            check_user_operation(
                8453,
                &s.owner,
                hexnum(&op.nonce)?,
                op,
                &current,
                s.authorization.as_ref(),
            )?;
            s.verify_calls(op, &current)?;
            let signature = alloy_primitives::hex::encode_prefixed(s.sign_hash(*hash)?);
            let mut rpc = serde_json::to_value(op).map_err(|_| SignerError::InvalidInput)?;
            rpc["signature"] = json!(signature);
            if let Some(a) = &s.authorization {
                rpc["eip7702Auth"] = json!({"chainId":"0x2105","address":a.address,"nonce":format!("0x{:x}",a.nonce),"r":a.r,"s":a.s,"yParity":format!("0x{:x}",a.y_parity)});
            }
            Ok(NativeSignedEarnUserOperation {
                operation_id: s.terms.operation_id.clone(),
                revision: s.terms.revision,
                user_operation_hash: format!("{hash:#x}"),
                signature,
                rpc_user_operation: rpc.to_string(),
                review_hash: s.review_hash.clone().ok_or(SignerError::InvalidInput)?,
            })
        })();
        s.guard.invalidate();
        s.seed = None;
        result
    }
    pub fn invalidate(&self) {
        if let Ok(mut s) = self.state.lock() {
            s.guard.invalidate();
            s.seed = None;
        }
    }
}

impl Drop for SponsoredVaultOperationV3 {
    fn drop(&mut self) {
        if let Ok(s) = self.state.get_mut() {
            s.seed = None;
            s.guard.invalidate();
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    fn build_with_action(
        fresh: bool,
        returning: bool,
    ) -> (
        Arc<SponsoredVaultOperationV3>,
        EarnGuardedVaultState,
        NativeSponsoredState,
        String,
    ) {
        build_with_fee_limit(fresh, returning, 5)
    }
    fn build_with_fee_limit(
        fresh: bool,
        returning: bool,
        maximum: u64,
    ) -> (
        Arc<SponsoredVaultOperationV3>,
        EarnGuardedVaultState,
        NativeSponsoredState,
        String,
    ) {
        let (guard, mut g) = if returning {
            crate::earn_guarded::tests::sponsored_return_fixture()
        } else {
            crate::earn_guarded::tests::fixture(8453, "deposit", "0", false)
        };
        let scope: Value = parse(&guard.sponsored_context().unwrap()).unwrap();
        if !fresh {
            g.sender_code = format!("0xef0100{}", IMPLEMENTATION[2..].to_lowercase());
        }
        let mut s = super::super::tests::state(143);
        s.chain_id = 8453;
        s.owner = g.owner.clone();
        s.sender_code = g.sender_code.clone();
        s.block_number = g.block_number;
        s.parent_hash = g.parent_hash.clone();
        s.block_hash = g.block_hash.clone();
        s.entry_point_nonce = if returning { "0x7" } else { "0x4" }.into();
        s.paymaster_allowance_atoms = "0".into();
        s.token_balance_atoms = if returning { "1000006" } else { "1000" }.into();
        let token = crate::swap::pins::funding_source(8453).unwrap().usdc;
        let pins = json!({"chainId":8453,"gasToken":token,"tokenCodeHash":s.token_code_hash,"paymasterCodeHash":s.paymaster_code_hash,"entryPointCodeHash":s.entry_point_code_hash,"implementationCodeHash":s.implementation_code_hash});
        let terms = json!({"operationId":"child_1","revision":1,"walletGeneration":scope["walletGeneration"],"intentId":scope["intentId"],"cycleIndex":5,"investmentSlot":0,"maximumFeeAtoms":maximum.to_string(),"retainedGasTokenAtoms":"1"});
        let signer = SponsoredVaultOperationV3::new(
            guard,
            pins.to_string(),
            terms.to_string(),
            g.clone(),
            s.clone(),
            vec![0; 32],
        )
        .unwrap();
        let mut op = super::super::tests::op();
        op["sender"] = json!(s.owner);
        op["nonce"] = json!(s.entry_point_nonce);
        let checked = signer.state.lock().unwrap();
        let mut calls = vec![
            token_call(
                &token.to_string(),
                "approve",
                PAYMASTER,
                U256::from(maximum),
            )
            .unwrap(),
        ];
        calls.extend(checked.calls.iter().map(|c| Call {
            to: c.to,
            data: c.data.clone(),
        }));
        op["callData"] = json!(alloy_primitives::hex::encode_prefixed(encode_calls(&calls)));
        let mut data = bytes(op["paymasterData"].as_str().unwrap(), 4096).unwrap();
        data[14..34].copy_from_slice(token.as_slice());
        op["paymasterData"] = json!(alloy_primitives::hex::encode_prefixed(data));
        if fresh {
            op["factory"] = json!("0x7702");
            op["factoryData"] = json!("0x");
        }
        drop(checked);
        (signer, g, s, op.to_string())
    }
    fn with_fee_cap(operation: &str, cap: u64) -> UserOp {
        let mut op: UserOp = parse(operation).unwrap();
        let mut data = bytes(&op.paymaster_data, 4096).unwrap();
        let native_cost = U256::from(210001u64) * U256::from(1_000_000_000u64);
        let rate = U256::from(cap) * U256::from(10u128.pow(18)) / native_cost;
        data[50..82].copy_from_slice(&rate.to_be_bytes::<32>());
        op.paymaster_data = alloy_primitives::hex::encode_prefixed(data);
        let token = crate::swap::pins::funding_source(8453).unwrap().usdc;
        assert_eq!(fee_cap(&op, &token.to_string()).unwrap(), U256::from(cap));
        op
    }
    fn replacement_fixture() -> (
        Arc<SponsoredVaultOperationV3>,
        EarnGuardedVaultState,
        NativeSponsoredState,
        UserOp,
    ) {
        let (signer, guarded, mut observed, operation) = build_with_fee_limit(false, false, 100);
        observed.paymaster_allowance_atoms = "30".into();
        let op = with_fee_cap(&operation, 40);
        (signer, guarded, observed, op)
    }
    #[test]
    fn consecutive_operations_replace_partial_paymaster_allowance_with_reviewed_maximum() {
        let (first, g, mut observed, mut op) = replacement_fixture();
        observed.paymaster_allowance_atoms = "0".into();
        op = with_fee_cap(&serde_json::to_string(&op).unwrap(), 70);
        first
            .prepare_final(
                serde_json::to_string(&op).unwrap(),
                None,
                observed.clone(),
                g.clone(),
                reference(&g),
            )
            .unwrap();
        first.approve(first.review_hash().unwrap()).unwrap();
        let signed_first = first
            .sign(observed.clone(), g.clone(), reference(&g))
            .unwrap();
        let (second, mut next_g, mut next, mut next_op) = replacement_fixture();
        assert_eq!(next.owner, observed.owner);
        next.paymaster_allowance_atoms = (U256::from(100) - U256::from(70)).to_string();
        next.token_balance_atoms =
            (dec(&observed.token_balance_atoms).unwrap() - U256::from(70)).to_string();
        next.entry_point_nonce = "0x5".into();
        next_op.nonce = next.entry_point_nonce.clone();
        next_g.asset_balance_atoms = "2000000".into();
        next_g.shares_atoms = "4000000000000000000".into();
        let review = second
            .prepare_final(
                serde_json::to_string(&next_op).unwrap(),
                None,
                next.clone(),
                next_g.clone(),
                reference(&next_g),
            )
            .unwrap();
        assert!(review.contains("USDC gas fee limit 100"));
        second.approve(second.review_hash().unwrap()).unwrap();
        let signed_second = second
            .sign(next.clone(), next_g.clone(), reference(&next_g))
            .unwrap();
        assert_ne!(
            signed_first.user_operation_hash,
            signed_second.user_operation_hash
        );
        let signed: UserOp = parse(&signed_second.rpc_user_operation).unwrap();
        let state = second.state.lock().unwrap();
        let calls = decode_calls(&bytes(&signed.call_data, 16384).unwrap()).unwrap();
        assert!(
            calls.first()
                == Some(
                    &token_call(&state.pins.gas_token, "approve", PAYMASTER, U256::from(100))
                        .unwrap()
                )
        );
        assert!(calls[1..] == state.calls);
        assert_eq!(signed.sender, observed.owner);
        assert_eq!(signed.nonce, "0x5");
    }
    #[test]
    fn replacement_keeps_exact_approval_calls_fee_ceiling_owner_and_reserves() {
        let (signer, g, observed, op) = replacement_fixture();
        let encoded = serde_json::to_string(&op).unwrap();
        for (prior, balance, owner) in [
            ("101", "1000", observed.owner.as_str()),
            ("30", "100", observed.owner.as_str()),
            ("30", "1000", PAYMASTER),
        ] {
            let mut wrong = observed.clone();
            wrong.paymaster_allowance_atoms = prior.into();
            wrong.token_balance_atoms = balance.into();
            wrong.owner = owner.into();
            assert!(
                signer
                    .prepare_final(encoded.clone(), None, wrong, g.clone(), reference(&g))
                    .is_err()
            );
        }
        let mut wrong = with_fee_cap(&encoded, 101);
        assert!(
            signer
                .prepare_final(
                    serde_json::to_string(&wrong).unwrap(),
                    None,
                    observed.clone(),
                    g.clone(),
                    reference(&g)
                )
                .is_err()
        );
        for case in 0..7 {
            let mut calls = decode_calls(&bytes(&op.call_data, 16384).unwrap()).unwrap();
            match case {
                0 => {
                    calls.remove(0);
                }
                1 => {
                    calls[0] = token_call(
                        &signer.state.lock().unwrap().pins.gas_token,
                        "approve",
                        PAYMASTER,
                        U256::from(40),
                    )
                    .unwrap()
                }
                2 => {
                    calls[0] = token_call(
                        &signer.state.lock().unwrap().pins.gas_token,
                        "approve",
                        PAYMASTER,
                        U256::from(101),
                    )
                    .unwrap()
                }
                3 => {
                    calls[0] = token_call(
                        &signer.state.lock().unwrap().pins.gas_token,
                        "approve",
                        IMPLEMENTATION,
                        U256::from(100),
                    )
                    .unwrap()
                }
                4 => {
                    calls[0] =
                        token_call(IMPLEMENTATION, "approve", PAYMASTER, U256::from(100)).unwrap()
                }
                5 => calls.push(
                    token_call(
                        &signer.state.lock().unwrap().pins.gas_token,
                        "transfer",
                        PAYMASTER,
                        U256::from(1),
                    )
                    .unwrap(),
                ),
                6 => calls.swap(0, 1),
                _ => unreachable!(),
            }
            wrong = op.clone();
            wrong.call_data = alloy_primitives::hex::encode_prefixed(encode_calls(&calls));
            assert!(
                signer
                    .prepare_final(
                        serde_json::to_string(&wrong).unwrap(),
                        None,
                        observed.clone(),
                        g.clone(),
                        reference(&g)
                    )
                    .is_err(),
                "case {case}"
            );
        }
        let mut wrong_owner = op.clone();
        wrong_owner.sender = PAYMASTER.into();
        assert!(
            signer
                .prepare_final(
                    serde_json::to_string(&wrong_owner).unwrap(),
                    None,
                    observed.clone(),
                    g.clone(),
                    reference(&g)
                )
                .is_err()
        );
        assert!(
            signer
                .prepare_final(encoded, None, observed, g.clone(), reference(&g))
                .is_ok()
        );
    }
    #[test]
    fn sufficient_allowance_requires_no_additional_paymaster_approval() {
        let (signer, g, mut observed, mut op) = replacement_fixture();
        for prior in ["40", "100"] {
            observed.paymaster_allowance_atoms = prior.into();
            let state = signer.state.lock().unwrap();
            assert!(state.verify_calls(&op, &observed).is_err());
            op.call_data = alloy_primitives::hex::encode_prefixed(encode_calls(&state.calls));
            assert!(state.verify_calls(&op, &observed).is_ok());
            // Restore the replacement approval for the next sufficient allowance case.
            let mut calls = vec![
                token_call(&state.pins.gas_token, "approve", PAYMASTER, U256::from(100)).unwrap(),
            ];
            calls.extend(decode_calls(&bytes(&op.call_data, 16384).unwrap()).unwrap());
            op.call_data = alloy_primitives::hex::encode_prefixed(encode_calls(&calls));
        }
        assert!(
            signer
                .prepare_final(
                    serde_json::to_string(&op).unwrap(),
                    None,
                    observed,
                    g.clone(),
                    reference(&g)
                )
                .is_err()
        );
    }
    fn reference(g: &EarnGuardedVaultState) -> NativeGasReference {
        NativeGasReference {
            chain_id: 8453,
            reviewed_block_number: g.block_number,
            canonical_reviewed_block_hash: g.block_hash.clone(),
            current_block_number: g.block_number,
            current_block_hash: g.block_hash.clone(),
            observed_at_ms: g.observed_at_ms,
        }
    }
    #[test]
    fn exact_guarded_batch_signs_for_investment_key_with_hard_allowance_and_separate_delegation_review()
     {
        for fresh in [false, true] {
            let (signer, g, s, op) = build_with_action(fresh, false);
            let auth = if fresh {
                assert!(signer.prepare_delegation().unwrap().contains("persistent"));
                signer.approve(signer.review_hash().unwrap()).unwrap();
                let auth = signer
                    .sign_delegation(s.clone(), g.clone(), reference(&g))
                    .unwrap();
                assert_eq!(auth.from, g.owner);
                Some(auth)
            } else {
                None
            };
            let mut wrong: Value = parse(&op).unwrap();
            wrong["callData"] = json!("0xab");
            assert!(
                signer
                    .prepare_final(
                        wrong.to_string(),
                        auth.clone(),
                        s.clone(),
                        g.clone(),
                        reference(&g)
                    )
                    .is_err()
            );
            let review = signer
                .prepare_final(op, auth, s.clone(), g.clone(), reference(&g))
                .unwrap();
            assert!(review.contains("USDC gas fee limit 5"));
            signer.approve(signer.review_hash().unwrap()).unwrap();
            let result = signer.sign(s.clone(), g.clone(), reference(&g)).unwrap();
            assert_eq!(result.operation_id, "child_1");
            assert!(signer.sign(s, g.clone(), reference(&g)).is_err());
        }
    }
    #[test]
    fn private_return_requires_exact_scoped_transfer_fee_and_entrypoint_nonce() {
        let token = "0x1111111111111111111111111111111111111111";
        let recipient = "0x2222222222222222222222222222222222222222";
        let valid = json!({"privateReturn":{"scope":{"transferTransport":"entrypoint-v0.8","transferAtoms":"13","maximumGasFeeUsdcAtoms":"5","originalNonce":"7"},"authenticatedQuote":{"amountAtoms":"13","recipient":recipient}}});
        let check_scope = |scope: &Value| {
            verified_return_nonce(
                scope,
                token,
                "13",
                U256::from(5),
                &[token_call(token, "transfer", recipient, U256::from(13)).unwrap()],
            )
        };
        assert_eq!(check_scope(&valid).unwrap(), U256::from(7));
        for (field, value) in [
            ("transferTransport", json!("eoa")),
            ("maximumGasFeeUsdcAtoms", json!("4")),
            ("originalNonce", json!("18446744073709551616")),
            ("transferAtoms", json!("12")),
        ] {
            let mut wrong = valid.clone();
            wrong["privateReturn"]["scope"][field] = value;
            assert!(check_scope(&wrong).is_err());
        }
        let mut wrong = valid.clone();
        wrong["privateReturn"]["authenticatedQuote"]["recipient"] = json!(token);
        assert!(check_scope(&wrong).is_err());
    }
    #[test]
    fn expired_monotonic_authority_and_switched_return_nonce_reject_live_state() {
        let (op, g, mut observed, _) = build_with_action(false, false);
        let mut s = op.state.lock().unwrap();
        s.return_nonce = Some(U256::from(4));
        assert!(s.check_observations(&observed, &g).is_ok());
        observed.entry_point_nonce = "0x5".into();
        assert!(s.check_observations(&observed, &g).is_err());
        s.monotonic_deadline = Instant::now();
        assert!(s.live().is_err());
    }
    #[test]
    fn signed_private_return_keeps_exact_transfer_and_independent_usdc_gas_reserve() {
        let (signer, g, mut s, op) = build_with_action(false, true);
        s.paymaster_allowance_atoms = "3".into();
        let op = serde_json::to_string(&with_fee_cap(&op, 4)).unwrap();
        let mut short = s.clone();
        short.token_balance_atoms = "1000005".into();
        assert!(
            signer
                .prepare_final(op.clone(), None, short, g.clone(), reference(&g))
                .is_err()
        );
        let mut stale = s.clone();
        stale.entry_point_nonce = "0x8".into();
        assert!(
            signer
                .prepare_final(op.clone(), None, stale, g.clone(), reference(&g))
                .is_err()
        );
        let review = signer
            .prepare_final(op, None, s.clone(), g.clone(), reference(&g))
            .unwrap();
        assert!(review.contains("entrypoint-v0.8"));
        signer.approve(signer.review_hash().unwrap()).unwrap();
        assert!(signer.sign(s, g.clone(), reference(&g)).is_ok());
    }
    #[test]
    fn changed_final_allowance_revokes_approved_vault_user_operation() {
        let (signer, g, mut s, op) = build_with_action(false, false);
        signer
            .prepare_final(op, None, s.clone(), g.clone(), reference(&g))
            .unwrap();
        signer.approve(signer.review_hash().unwrap()).unwrap();
        s.paymaster_allowance_atoms = "6".into();
        assert!(signer.sign(s.clone(), g.clone(), reference(&g)).is_err());
        s.paymaster_allowance_atoms = "0".into();
        assert!(signer.sign(s, g.clone(), reference(&g)).is_err());
    }
}
