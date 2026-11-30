//! Avalanche's constrained EIP-2612/MEE source transport. Both native engines use this policy.
//!
//! Hashing follows ERC-4337 v0.7 and MEEUserOpHashLib.sol (double keccak of the
//! ABI-encoded userOp hash/windows), then OpenZeppelin SimpleMerkleTree's sorted
//! complete binary tree. The permit deadline is that root, never a clock expiry.
//! The supported SDK 2.0.3 call grammar is intentionally exact and fails closed.
use crate::{SignerError, swap::evm};
use alloy_primitives::{Address, B256, U256, address, keccak256};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) const CHAIN: u64 = 43114;
pub(crate) const TOKEN: Address = address!("0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E");
pub(crate) const FACTORY: Address = address!("0x0000b1C08f1418dA76B5E99c1Bf5718486cf8c53");
pub(crate) const IMPLEMENTATION: Address = address!("0x0000B1c01cB3b5770D8806f0D214d50131a08a5B");
pub(crate) const VALIDATOR: Address = address!("0x0000B1C0790E5a28293276C320d2B95D651dBaD6");
pub(crate) const BOOTSTRAP: Address = address!("0x0000B1c0A80cb7DD166a15e7390b8A4Ced4500C6");
pub(crate) const PAYMASTER: Address = address!("0x00e13d60ac6d8DBC9786f77ef9F6696e8E2a075F");
pub(crate) const ENTRY_POINT: Address = address!("0x0000000071727De22E5E9d8BAf0edAc6f37da032");
pub(crate) const ORIGIN: &str = "nep141:avax-0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e.omdep.near";
const PERMIT_TYPE: &str =
    "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Prepared {
    pub version: u32,
    pub transport: String,
    pub chain_id: u64,
    pub owner: Address,
    pub token: Address,
    pub origin_asset: String,
    pub deposit_address: Address,
    pub refund_owner: Address,
    pub principal_atoms: String,
    pub maximum_source_debit_atoms: String,
    pub maximum_fee_atoms: String,
    pub budget_atoms: String,
    pub permit_nonce: String,
    pub companion: Address,
    pub mee_version: String,
    pub quote: Value,
    pub trigger: Value,
}
/// Constructed solely from native fixed-RPC reads, never a backend/JS proposal.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct State {
    pub chain_id: u64,
    pub owner: Address,
    pub observed_at: u64,
    pub block_number: u64,
    pub block_hash: B256,
    pub parent_hash: B256,
    pub token_balance_atoms: String,
    pub token_decimals: u32,
    pub permit_nonce: String,
    pub domain_separator: B256,
    /// computeAccountAddress(initData, bytes32(0)) on the fixed factory.
    pub companion: Address,
    pub companion_code: String,
    pub factory_implementation: Address,
    pub user_operation_nonces: [String; 3],
    pub contract_code_hashes: std::collections::BTreeMap<String, B256>,
    #[serde(default)]
    pub companion_implementation: Option<Address>,
    #[serde(default)]
    pub validator_owner: Option<Address>,
}
#[derive(Clone, Debug)]
pub(crate) struct Checked {
    pub root: B256,
    pub digest: B256,
    pub fee: U256,
    pub debit: U256,
}
fn s<'a>(v: &'a Value, k: &str) -> Result<&'a str, SignerError> {
    v[k].as_str().ok_or(SignerError::InvalidInput)
}
fn n(v: &Value, k: &str) -> Result<U256, SignerError> {
    evm::decimal(s(v, k)?)
}
fn a(v: &Value, k: &str) -> Result<Address, SignerError> {
    evm::addr(s(v, k)?)
}
fn b(v: &Value, k: &str) -> Result<Vec<u8>, SignerError> {
    evm::hex_bytes(s(v, k)?)
}
fn h(v: &Value, k: &str) -> Result<B256, SignerError> {
    s(v, k)?.parse().map_err(|_| SignerError::InvalidInput)
}
fn hash_words(words: &[[u8; 32]]) -> B256 {
    keccak256(words.iter().flatten().copied().collect::<Vec<_>>())
}
fn u(v: U256) -> [u8; 32] {
    evm::word_u256(v)
}
fn packed_pair(high: U256, low: U256) -> Result<[u8; 32], SignerError> {
    if high > U256::from(u128::MAX) || low > U256::from(u128::MAX) {
        return Err(SignerError::InvalidInput);
    }
    Ok(u((high << 128) | low))
}
fn user_op_hash(op: &Value) -> Result<B256, SignerError> {
    let allowed = [
        "sender",
        "nonce",
        "initCode",
        "callData",
        "callGasLimit",
        "verificationGasLimit",
        "preVerificationGas",
        "maxFeePerGas",
        "maxPriorityFeePerGas",
        "paymasterAndData",
    ];
    if op.as_object().is_none_or(|o| {
        o.len() != allowed.len() || o.keys().any(|k| !allowed.contains(&k.as_str()))
    }) {
        return Err(SignerError::InvalidInput);
    }
    let inner = hash_words(&[
        evm::word_address(a(op, "sender")?),
        u(n(op, "nonce")?),
        keccak256(b(op, "initCode")?).0,
        keccak256(b(op, "callData")?).0,
        packed_pair(n(op, "verificationGasLimit")?, n(op, "callGasLimit")?)?,
        u(n(op, "preVerificationGas")?),
        packed_pair(n(op, "maxPriorityFeePerGas")?, n(op, "maxFeePerGas")?)?,
        keccak256(b(op, "paymasterAndData")?).0,
    ]);
    Ok(hash_words(&[
        inner.0,
        evm::word_address(ENTRY_POINT),
        u(U256::from(CHAIN)),
    ]))
}
fn mee_hash(op: B256, lower: u64, upper: u64) -> B256 {
    keccak256(hash_words(&[
        op.0,
        u(U256::from(lower)),
        u(U256::from(upper)),
    ]))
}
fn pair(mut a: B256, mut b: B256) -> B256 {
    if a > b {
        std::mem::swap(&mut a, &mut b)
    }
    hash_words(&[a.0, b.0])
}
fn checked_root(quote: &Value) -> Result<B256, SignerError> {
    let ops = quote["userOps"]
        .as_array()
        .filter(|v| v.len() == 3)
        .ok_or(SignerError::InvalidInput)?;
    let mut leaves = Vec::new();
    for op in ops {
        if s(op, "chainId")? != "43114" || op["shortEncoding"] != false {
            return Err(SignerError::InvalidInput);
        }
        let raw = user_op_hash(&op["userOp"])?;
        let lower = op["lowerBoundTimestamp"]
            .as_u64()
            .ok_or(SignerError::InvalidInput)?;
        let upper = op["upperBoundTimestamp"]
            .as_u64()
            .ok_or(SignerError::InvalidInput)?;
        let leaf = mee_hash(raw, lower, upper);
        if raw != h(op, "userOpHash")? || leaf != h(op, "meeUserOpHash")? {
            return Err(SignerError::InvalidInput);
        }
        leaves.push(leaf);
    }
    leaves.sort();
    // OZ complete tree: leaves occupy reversed tail; parents are commutative.
    let root = pair(leaves[2], pair(leaves[0], leaves[1]));
    if root != h(quote, "hash")? {
        return Err(SignerError::InvalidInput);
    }
    Ok(root)
}
pub(crate) fn parse_prepared(text: &str) -> Result<Prepared, SignerError> {
    if text.len() > 131072 {
        return Err(SignerError::InvalidInput);
    }
    serde_json::from_str(text).map_err(|_| SignerError::InvalidInput)
}
pub(crate) fn parse_state(text: &str) -> Result<State, SignerError> {
    if text.len() > 32768 {
        return Err(SignerError::InvalidInput);
    }
    serde_json::from_str(text).map_err(|_| SignerError::InvalidInput)
}
/// Native hosts use this fixed query for deterministic companion derivation.
#[uniffi::export]
pub fn avalanche_permit_companion_query(owner: String) -> Result<String, SignerError> {
    let owner = evm::addr(&owner)?;
    if owner == Address::ZERO {
        return Err(SignerError::InvalidInput);
    }
    let f: Value = serde_json::from_str(include_str!("source_permit_fixture.json"))
        .map_err(|_| SignerError::CryptoFailed)?;
    let template = s(&f["quote"]["paymentInfo"], "initCode")?.to_ascii_lowercase();
    let template = template.replace(
        s(&f, "owner")?.trim_start_matches("0x"),
        owner.to_string().trim_start_matches("0x"),
    );
    let bytes = evm::hex_bytes(&template)?;
    if bytes.get(..20) != Some(FACTORY.as_slice()) {
        return Err(SignerError::CryptoFailed);
    }
    let mut data = evm::selector("computeAccountAddress(bytes,bytes32)").to_vec();
    data.extend_from_slice(&bytes[24..]);
    Ok(json!({"to":FACTORY,"data":alloy_primitives::hex::encode_prefixed(data)}).to_string())
}
pub(crate) fn domain() -> B256 {
    evm::domain_separator("USD Coin", "2", CHAIN, TOKEN)
}
pub(crate) fn permit_digest(
    owner: Address,
    spender: Address,
    value: U256,
    nonce: U256,
    root: B256,
) -> B256 {
    evm::typed_hash(
        domain(),
        PERMIT_TYPE,
        &[
            evm::word_address(owner),
            evm::word_address(spender),
            u(value),
            u(nonce),
            root.0,
        ],
    )
}
// A measured canonical grammar, not trusted hash hints. Every byte is reconstructed
// with the approved identities, principal/fee and execution nonce. No approve,
// delegatecall, module installation or arbitrary composability program is admitted.
fn expected_bytes(p: &Prepared, index: usize, key: &str) -> Result<Vec<u8>, SignerError> {
    let f: Value = serde_json::from_str(include_str!("source_permit_fixture.json"))
        .map_err(|_| SignerError::CryptoFailed)?;
    let mut data = s(&f["quote"]["userOps"][index]["userOp"], key)?.to_ascii_lowercase();
    for (from, to) in [
        (s(&f, "owner")?.to_string(), p.owner.to_string()),
        (s(&f, "companion")?.to_string(), p.companion.to_string()),
        (s(&f, "deposit")?.to_string(), p.deposit_address.to_string()),
        (
            s(&f["quote"], "node")?.to_string(),
            s(&p.quote, "node")?.to_string(),
        ),
    ] {
        data = data.replace(
            from.trim_start_matches("0x").to_ascii_lowercase().as_str(),
            to.trim_start_matches("0x").to_ascii_lowercase().as_str(),
        );
    }
    if key == "callData" {
        if index == 0 {
            data = data.replace(
                &format!("{:064x}", U256::from(196626)),
                &format!("{:064x}", evm::decimal(&p.maximum_fee_atoms)?),
            );
        }
        if index == 1 {
            data = data.replace(
                &format!("{:064x}", U256::from(9000000)),
                &format!("{:064x}", evm::decimal(&p.principal_atoms)?),
            );
        }
        if index == 2 {
            // Cleanup guards principal-operation nonce consumption via EntryPoint.getNonce.
            let old = n(&f["quote"]["userOps"][1]["userOp"], "nonce")?;
            let new = n(&p.quote["userOps"][1]["userOp"], "nonce")?;
            data = data.replace(
                &format!(
                    "{:064x}",
                    old.checked_add(U256::from(1))
                        .ok_or(SignerError::InvalidInput)?
                ),
                &format!(
                    "{:064x}",
                    new.checked_add(U256::from(1))
                        .ok_or(SignerError::InvalidInput)?
                ),
            );
            data = data.replace(
                &format!("{:048x}", old >> 64),
                &format!("{:048x}", new >> 64),
            );
        }
    }
    evm::hex_bytes(&data)
}
pub(crate) fn contract_pins() -> [(&'static str, Address, &'static str); 6] {
    [
        (
            "implementation",
            IMPLEMENTATION,
            "0x8c25e21a32de06cf23ab073c84a1cb7092d833bea0db39a6dbe6f6d2c4ac874f",
        ),
        (
            "factory",
            FACTORY,
            "0x5c1339629ecfbfe0a927d53c43c1cfe9fae7dd5b72c9f1e37138ad6725fa8163",
        ),
        (
            "bootstrap",
            BOOTSTRAP,
            "0x0f14a2afec4272695a2535ab79520d0acb6b2c3397a1e8e0cb0efd735a571f64",
        ),
        (
            "validator",
            VALIDATOR,
            "0x79891eb24093b0bee926418d046fd7c374efd968c471936e279d852050367dc4",
        ),
        (
            "entryPoint",
            ENTRY_POINT,
            "0x8db5ff695839d655407cc8490bb7a5d82337a86a6b39c3f0258aa6c3b582fc58",
        ),
        (
            "paymaster",
            PAYMASTER,
            "0x54376d1426484eddd2c60a073bc098624f5be26cd68114064b94cd10c7949c75",
        ),
    ]
}
fn keys(v: &Value, allowed: &[&str]) -> Result<(), SignerError> {
    if v.as_object()
        .is_none_or(|o| o.keys().any(|k| !allowed.contains(&k.as_str())))
    {
        return Err(SignerError::InvalidInput);
    }
    Ok(())
}
/// Watch-only planning checks the exact source binding and executable bytes before
/// a fee-driven Aurora requote. Signing still requires the independent fresh State.
pub(crate) fn check_plan_binding(
    p: &Prepared,
    owner: Address,
    deposit: Address,
    budget: U256,
    now: u64,
) -> Result<Checked, SignerError> {
    let principal = evm::decimal(&p.principal_atoms)?;
    let fee = evm::decimal(&p.maximum_fee_atoms)?;
    let debit = evm::decimal(&p.maximum_source_debit_atoms)?;
    if p.version != 3
        || p.transport != "biconomy-permit"
        || p.chain_id != CHAIN
        || p.owner != owner
        || p.refund_owner != owner
        || p.token != TOKEN
        || p.origin_asset != ORIGIN
        || p.deposit_address != deposit
        || p.mee_version != "2.2.3"
        || owner == Address::ZERO
        || deposit == Address::ZERO
        || deposit == owner
        || p.companion == Address::ZERO
        || p.companion == owner
        || p.companion == deposit
        || principal.is_zero()
        || fee.is_zero()
        || principal.checked_add(fee) != Some(debit)
        || debit > budget
        || evm::decimal(&p.budget_atoms)? != budget
    {
        return Err(SignerError::InvalidInput);
    }
    let payment = &p.quote["paymentInfo"];
    if s(&p.quote, "quoteType")? != "permit"
        || a(payment, "eoa")? != owner
        || a(payment, "sender")? != p.companion
        || a(payment, "token")? != TOKEN
        || s(payment, "chainId")? != "43114"
        || payment["sponsored"] != false
        || payment["shortEncoding"] != false
        || n(payment, "tokenWeiAmount")? != fee
        || a(&p.trigger, "tokenAddress")? != TOKEN
        || p.trigger["chainId"] != CHAIN
        || n(&p.trigger, "amount")? != debit
    {
        return Err(SignerError::InvalidInput);
    }
    keys(
        &p.trigger,
        &["tokenAddress", "chainId", "gasLimit", "amount"],
    )?;
    let root = checked_root(&p.quote)?;
    let mut nonces = std::collections::HashSet::new();
    let initial = b(&p.quote["userOps"][0]["userOp"], "initCode")?;
    if !initial.is_empty() && initial != expected_bytes(p, 0, "initCode")? {
        return Err(SignerError::InvalidInput);
    }
    if b(payment, "initCode")? != initial
        || n(payment, "nonce")? != n(&p.quote["userOps"][0]["userOp"], "nonce")?
    {
        return Err(SignerError::InvalidInput);
    }
    for i in 0..3 {
        let op = &p.quote["userOps"][i];
        let raw = &op["userOp"];
        let lower = op["lowerBoundTimestamp"]
            .as_u64()
            .ok_or(SignerError::InvalidInput)?;
        let upper = op["upperBoundTimestamp"]
            .as_u64()
            .ok_or(SignerError::InvalidInput)?;
        if a(raw, "sender")? != p.companion
            || !nonces.insert(n(raw, "nonce")?)
            || op["isCleanUpUserOp"].as_bool().unwrap_or(false) != (i == 2)
            || b(raw, "callData")? != expected_bytes(p, i, "callData")?
            || i > 0 && !b(raw, "initCode")?.is_empty()
            || upper <= now.saturating_add(30)
            || upper > now.saturating_add(1200)
            || lower > now.saturating_add(30)
            || lower >= upper
            || b(raw, "paymasterAndData")?.get(..20) != Some(PAYMASTER.as_slice())
        {
            return Err(SignerError::InvalidInput);
        }
    }
    Ok(Checked {
        root,
        digest: permit_digest(
            owner,
            p.companion,
            debit,
            evm::decimal(&p.permit_nonce)?,
            root,
        ),
        fee,
        debit,
    })
}
pub(crate) fn ready(p: &Prepared, now: u64) -> bool {
    p.quote["userOps"].as_array().is_some_and(|ops| {
        ops.len() == 3
            && ops.iter().all(|op| {
                op["upperBoundTimestamp"]
                    .as_u64()
                    .is_some_and(|upper| upper > now.saturating_add(30))
            })
    })
}
pub(crate) fn check(
    p: &Prepared,
    owner: Address,
    deposit: Address,
    principal: U256,
    budget: U256,
    state: &State,
    now: u64,
) -> Result<Checked, SignerError> {
    if !ready(p, now) {
        return Err(SignerError::Expired);
    }
    let debit = evm::decimal(&p.maximum_source_debit_atoms)?;
    let fee = evm::decimal(&p.maximum_fee_atoms)?;
    if p.version != 3
        || p.transport != "biconomy-permit"
        || p.chain_id != CHAIN
        || p.owner != owner
        || p.refund_owner != owner
        || p.token != TOKEN
        || p.origin_asset != ORIGIN
        || p.deposit_address != deposit
        || p.mee_version != "2.2.3"
        || principal.is_zero()
        || fee.is_zero()
        || evm::decimal(&p.principal_atoms)? != principal
        || evm::decimal(&p.budget_atoms)? != budget
        || principal.checked_add(fee) != Some(debit)
        || debit > budget
        || state.chain_id != CHAIN
        || state.owner != owner
        || state.token_decimals != 6
        || state.domain_separator != domain()
        || state.factory_implementation != IMPLEMENTATION
        || state.companion != p.companion
        || owner == Address::ZERO
        || deposit == Address::ZERO
        || deposit == owner
        || p.companion == Address::ZERO
        || p.companion == owner
        || p.companion == deposit
        || state.block_number == 0
        || state.block_hash == B256::ZERO
        || state.parent_hash == B256::ZERO
        || state.observed_at > now
        || now - state.observed_at > 30
        || evm::decimal(&state.token_balance_atoms)? < debit
        || evm::decimal(&state.permit_nonce)? != evm::decimal(&p.permit_nonce)?
    {
        return Err(SignerError::InvalidInput);
    }
    for (name, _, hash) in contract_pins() {
        if state.contract_code_hashes.get(name)
            != Some(&hash.parse().map_err(|_| SignerError::CryptoFailed)?)
        {
            return Err(SignerError::InvalidInput);
        }
    }
    let deployed = !evm::hex_bytes(&state.companion_code)?.is_empty();
    if deployed
        && (format!("{:#x}", keccak256(evm::hex_bytes(&state.companion_code)?))
            != "0x4469da6e1039b94adeb21375c3e56f552910d36f6603bab9199d3e052a9b492f"
            || state.companion_implementation != Some(IMPLEMENTATION)
            || state.validator_owner != Some(owner))
    {
        return Err(SignerError::InvalidInput);
    }
    let q = &p.quote;
    let payment = &q["paymentInfo"];
    keys(
        q,
        &[
            "hash",
            "node",
            "commitment",
            "paymentInfo",
            "userOps",
            "quoteType",
        ],
    )?;
    keys(
        payment,
        &[
            "sender",
            "initCode",
            "nonce",
            "token",
            "chainId",
            "verificationGasLimit",
            "eoa",
            "shortEncoding",
            "callGasLimit",
            "sponsored",
            "tokenAmount",
            "tokenWeiAmount",
            "tokenValue",
            "gasFee",
            "orchestrationFee",
        ],
    )?;
    keys(
        &p.trigger,
        &["tokenAddress", "chainId", "gasLimit", "amount"],
    )?;
    if s(q, "quoteType")? != "permit"
        || a(payment, "eoa")? != owner
        || a(payment, "sender")? != p.companion
        || a(payment, "token")? != TOKEN
        || s(payment, "chainId")? != "43114"
        || payment["sponsored"] != false
        || payment["shortEncoding"] != false
        || n(payment, "tokenWeiAmount")? != fee
        || a(&p.trigger, "tokenAddress")? != TOKEN
        || p.trigger["chainId"] != CHAIN
        || n(&p.trigger, "amount")? != debit
        || p.trigger.get("call").is_some()
        || p.trigger.get("approvalAmount").is_some()
    {
        return Err(SignerError::InvalidInput);
    }
    let ops = q["userOps"]
        .as_array()
        .filter(|a| a.len() == 3)
        .ok_or(SignerError::InvalidInput)?;
    let mut nonces = std::collections::HashSet::new();
    for (i, op) in ops.iter().enumerate() {
        let raw = &op["userOp"];
        let lower = op["lowerBoundTimestamp"]
            .as_u64()
            .ok_or(SignerError::InvalidInput)?;
        let upper = op["upperBoundTimestamp"]
            .as_u64()
            .ok_or(SignerError::InvalidInput)?;
        keys(
            op,
            &[
                "userOpHash",
                "meeUserOpHash",
                "lowerBoundTimestamp",
                "upperBoundTimestamp",
                "maxGasLimit",
                "maxFeePerGas",
                "chainId",
                "isCleanUpUserOp",
                "shortEncoding",
                "metadata",
                "userOp",
            ],
        )?;
        if n(raw, "nonce")? != evm::decimal(&state.user_operation_nonces[i])?
            || a(raw, "sender")? != p.companion
            || !nonces.insert(n(raw, "nonce")?)
            || upper <= now + 30
            || upper > now + 1200
            || lower > now + 30
            || lower >= upper
            || upper > 0xffffffffffff
            || op["isCleanUpUserOp"].as_bool().unwrap_or(false) != (i == 2)
            || b(raw, "callData")? != expected_bytes(p, i, "callData")?
            || b(raw, "initCode")?
                != if i == 0 && !deployed {
                    expected_bytes(p, i, "initCode")?
                } else {
                    vec![]
                }
            || n(raw, "maxPriorityFeePerGas")? > n(raw, "maxFeePerGas")?
            || n(raw, "maxFeePerGas")?.is_zero()
            || b(raw, "paymasterAndData")?.len() < 52
            || b(raw, "paymasterAndData")?.get(..20) != Some(PAYMASTER.as_slice())
        {
            return Err(SignerError::InvalidInput);
        }
    }
    if b(payment, "initCode")?
        != if deployed {
            vec![]
        } else {
            expected_bytes(p, 0, "initCode")?
        }
        || n(payment, "nonce")? != n(&ops[0]["userOp"], "nonce")?
    {
        return Err(SignerError::InvalidInput);
    }
    let root = checked_root(q)?;
    Ok(Checked {
        root,
        digest: permit_digest(
            owner,
            p.companion,
            debit,
            evm::decimal(&p.permit_nonce)?,
            root,
        ),
        fee,
        debit,
    })
}
pub(crate) fn continuity(old: &State, new: &State) -> Result<(), SignerError> {
    if new.block_number < old.block_number
        || new.owner != old.owner
        || new.permit_nonce != old.permit_nonce
        || new.companion != old.companion
        || new.token_balance_atoms != old.token_balance_atoms
        || new.user_operation_nonces != old.user_operation_nonces
        || new.contract_code_hashes != old.contract_code_hashes
        || new.companion_code != old.companion_code
        || new.companion_implementation != old.companion_implementation
        || new.validator_owner != old.validator_owner
        || new.block_number == old.block_number && new.block_hash != old.block_hash
        || new.block_number == old.block_number + 1 && new.parent_hash != old.block_hash
    {
        return Err(SignerError::InvalidInput);
    }
    Ok(())
}
pub(crate) fn signed_payload(
    p: &Prepared,
    signature: evm::RawSignature,
) -> Result<(String, Value), SignerError> {
    let mut bytes = vec![0x17, 0x7e, 0xee, 0x02];
    for word in [
        evm::word_address(TOKEN),
        evm::word_address(p.companion),
        domain().0,
        keccak256(PERMIT_TYPE).0,
        u(evm::decimal(&p.maximum_source_debit_atoms)?),
        u(U256::from(CHAIN)),
        u(evm::decimal(&p.permit_nonce)?),
        u(U256::from(signature.y_parity + 27)),
        signature.r,
        signature.s,
    ] {
        bytes.extend_from_slice(&word)
    }
    let sig = alloy_primitives::hex::encode_prefixed(bytes);
    let mut quote = p.quote.clone();
    quote["signature"] = json!(sig);
    Ok((sig, json!({"prepared":p,"signedQuote":quote})))
}
/// Receipts must come from the fixed native RPC or the authenticated gateway's
/// finalized canonical receipt adapter. Provider acceptance is not completion.
#[uniffi::export]
pub fn avalanche_permit_receipt(
    prepared_json: String,
    receipt_json: String,
) -> Result<String, SignerError> {
    let p = parse_prepared(&prepared_json)?;
    if receipt_json.len() > 1048576 {
        return Err(SignerError::InvalidInput);
    }
    let v: Value = serde_json::from_str(&receipt_json).map_err(|_| SignerError::InvalidInput)?;
    let root = checked_root(&p.quote)?;
    if v["version"] != 3
        || v["transport"] != "biconomy-permit"
        || v["sourceChainId"] != CHAIN
        || h(&v, "quoteHash")? != root
    {
        return Err(SignerError::InvalidInput);
    }
    let receipts = v["receipts"]
        .as_array()
        .filter(|v| v.len() <= 3)
        .ok_or(SignerError::InvalidInput)?;
    let mut hashes = std::collections::HashSet::new();
    let mut executed = [None; 3];
    let mut txs = [None; 3];
    let transfer = keccak256("Transfer(address,address,uint256)");
    let event =
        keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)");
    let (mut debit, mut pulled, mut principal, mut fee, mut refund) =
        (U256::ZERO, U256::ZERO, U256::ZERO, U256::ZERO, U256::ZERO);
    let add = |a: U256, b: U256| a.checked_add(b).ok_or(SignerError::InvalidInput);
    for receipt in receipts {
        let tx = h(receipt, "transactionHash")?;
        if tx == B256::ZERO
            || h(receipt, "blockHash")? == B256::ZERO
            || !hashes.insert(tx)
            || !matches!(s(receipt, "status")?, "success" | "0x1")
        {
            return Err(SignerError::InvalidInput);
        }
        let logs = receipt["logs"]
            .as_array()
            .filter(|l| l.len() <= 512)
            .ok_or(SignerError::InvalidInput)?;
        let mut log_indices = std::collections::HashSet::new();
        for log in logs {
            let index = log["logIndex"]
                .as_u64()
                .or_else(|| {
                    log["logIndex"]
                        .as_str()
                        .and_then(|s| evm::quantity(s).ok())
                        .and_then(|n| u64::try_from(n).ok())
                })
                .ok_or(SignerError::InvalidInput)?;
            if !log_indices.insert(index) {
                return Err(SignerError::InvalidInput);
            }
            let address = a(log, "address")?;
            let topics = log["topics"]
                .as_array()
                .filter(|t| !t.is_empty() && t.len() <= 4)
                .ok_or(SignerError::InvalidInput)?;
            let topic = |i: usize| -> Result<B256, SignerError> {
                topics
                    .get(i)
                    .and_then(Value::as_str)
                    .ok_or(SignerError::InvalidInput)?
                    .parse()
                    .map_err(|_| SignerError::InvalidInput)
            };
            let topic_address = |i: usize| -> Result<Address, SignerError> {
                let word = topic(i)?;
                if word.as_slice()[..12] != [0; 12] {
                    return Err(SignerError::InvalidInput);
                }
                Ok(Address::from_word(word))
            };
            let data = b(log, "data")?;
            if address == ENTRY_POINT && topic(0)? == event {
                if topics.len() != 4 || data.len() != 128 {
                    return Err(SignerError::InvalidInput);
                }
                let operation = topic(1)?;
                for i in 0..3 {
                    if operation == h(&p.quote["userOps"][i], "userOpHash")? {
                        let r = evm::AbiReader::new(&data);
                        if executed[i].is_some()
                            || topic_address(2)? != p.companion
                            || topic_address(3)? != PAYMASTER
                            || r.uint(0)? != n(&p.quote["userOps"][i]["userOp"], "nonce")?
                            || r.uint(32)? > U256::from(1)
                        {
                            return Err(SignerError::InvalidInput);
                        }
                        executed[i] = Some(r.uint(32)? == U256::from(1));
                        txs[i] = Some(tx);
                    }
                }
            }
            if address == TOKEN && topic(0)? == transfer {
                if topics.len() != 3 || data.len() != 32 {
                    return Err(SignerError::InvalidInput);
                }
                let from = topic_address(1)?;
                let to = topic_address(2)?;
                let amount = U256::from_be_slice(&data);
                if from == p.owner {
                    debit = add(debit, amount)?;
                    if to == p.companion {
                        pulled = add(pulled, amount)?;
                    } else if to == a(&p.quote, "node")? {
                        fee = add(fee, amount)?;
                    } else {
                        return Err(SignerError::InvalidInput);
                    }
                }
                if from == p.companion {
                    if to == p.deposit_address {
                        principal = add(principal, amount)?;
                    } else if to == p.owner {
                        refund = add(refund, amount)?;
                    } else {
                        return Err(SignerError::InvalidInput);
                    }
                }
            }
        }
    }
    if debit > evm::decimal(&p.maximum_source_debit_atoms)?
        || fee > evm::decimal(&p.maximum_fee_atoms)?
        || pulled > evm::decimal(&p.principal_atoms)?
        || refund > pulled
        || add(principal, refund)? > pulled
    {
        return Err(SignerError::InvalidInput);
    }
    if executed[0] == Some(true) && fee != evm::decimal(&p.maximum_fee_atoms)? {
        return Err(SignerError::InvalidInput);
    }
    if executed[1] == Some(true)
        && (principal != evm::decimal(&p.principal_atoms)? || pulled != principal)
    {
        return Err(SignerError::InvalidInput);
    }
    let cleanup = executed[2] == Some(true);
    let status = if executed == [Some(true); 3]
        && principal == evm::decimal(&p.principal_atoms)?
        && pulled == principal
        && fee == evm::decimal(&p.maximum_fee_atoms)?
    {
        "confirmed"
    } else if cleanup
        && executed.iter().all(Option::is_some)
        && principal.is_zero()
        && !refund.is_zero()
        && refund == pulled
    {
        "refunded"
    } else if executed.iter().any(Option::is_none) {
        "pending"
    } else if cleanup {
        "failed"
    } else {
        "uncertain"
    };
    Ok(json!({"quoteHash":root,"status":status,"sourceDebitAtoms":debit.to_string(),"feeAtoms":fee.to_string(),"principalAtoms":principal.to_string(),"refundAtoms":refund.to_string(),"cleanupComplete":cleanup,"transactionHash":txs[1]}).to_string())
}
#[allow(clippy::too_many_arguments)]
pub(crate) fn verify_saved(
    p: &Prepared,
    baseline: &State,
    payload: &Value,
    owner: Address,
    deposit: Address,
    principal: U256,
    budget: U256,
    root: B256,
) -> Result<(), SignerError> {
    let checked = check(
        p,
        owner,
        deposit,
        principal,
        budget,
        baseline,
        baseline.observed_at,
    )?;
    if checked.root != root
        || payload["prepared"] != serde_json::to_value(p).map_err(|_| SignerError::InvalidInput)?
    {
        return Err(SignerError::InvalidInput);
    }
    let mut quote = payload["signedQuote"].clone();
    let signature = quote
        .as_object_mut()
        .and_then(|m| m.remove("signature"))
        .ok_or(SignerError::InvalidInput)?;
    if quote != p.quote {
        return Err(SignerError::InvalidInput);
    }
    let sig = evm::hex_bytes(signature.as_str().ok_or(SignerError::InvalidInput)?)?;
    if sig.len() != 324 || sig[..4] != [0x17, 0x7e, 0xee, 0x02] {
        return Err(SignerError::InvalidInput);
    }
    let r = evm::AbiReader::new(&sig[4..]);
    let parity = r.uint(224)?;
    if !(U256::from(27)..=U256::from(28)).contains(&parity) {
        return Err(SignerError::InvalidInput);
    }
    let raw = evm::RawSignature {
        r: r.word(256)?
            .try_into()
            .map_err(|_| SignerError::InvalidInput)?,
        s: r.word(288)?
            .try_into()
            .map_err(|_| SignerError::InvalidInput)?,
        y_parity: u8::try_from(parity).map_err(|_| SignerError::InvalidInput)? - 27,
    };
    if signed_payload(p, raw)?.1 != *payload
        || evm::recover(checked.digest, &raw.r, &raw.s, raw.y_parity)? != owner
    {
        return Err(SignerError::InvalidInput);
    }
    Ok(())
}
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    pub(super) fn fixture() -> (Prepared, State) {
        let f: Value = serde_json::from_str(include_str!("source_permit_fixture.json")).unwrap();
        let p:Prepared=serde_json::from_value(json!({"version":3,"transport":"biconomy-permit","chainId":CHAIN,"owner":f["owner"],"token":TOKEN,"originAsset":ORIGIN,"depositAddress":f["deposit"],"refundOwner":f["owner"],"principalAtoms":"9000000","budgetAtoms":"10000000","maximumSourceDebitAtoms":"9196626","maximumFeeAtoms":"196626","permitNonce":"0","companion":f["companion"],"meeVersion":"2.2.3","quote":f["quote"],"trigger":f["trigger"]})).unwrap();
        let state = State {
            chain_id: CHAIN,
            owner: p.owner,
            observed_at: 1796038241,
            block_number: 10,
            block_hash: B256::repeat_byte(1),
            parent_hash: B256::repeat_byte(2),
            token_balance_atoms: "10000000".into(),
            token_decimals: 6,
            permit_nonce: "0".into(),
            domain_separator: domain(),
            companion: p.companion,
            companion_code: "0x".into(),
            factory_implementation: IMPLEMENTATION,
            user_operation_nonces: std::array::from_fn(|i| {
                s(&p.quote["userOps"][i]["userOp"], "nonce")
                    .unwrap()
                    .to_string()
            }),
            contract_code_hashes: contract_pins()
                .into_iter()
                .map(|(name, _, hash)| (name.to_string(), hash.parse().unwrap()))
                .collect(),
            companion_implementation: None,
            validator_owner: None,
        };
        (p, state)
    }
    pub(crate) fn rebound(owner: Address, now: u64) -> (Prepared, State) {
        let (mut p, mut state) = fixture();
        p.owner = owner;
        p.refund_owner = owner;
        state.owner = owner;
        state.observed_at = now;
        p.quote["paymentInfo"]["eoa"] = json!(owner);
        for i in 0..3 {
            p.quote["userOps"][i]["userOp"]["callData"] = json!(
                alloy_primitives::hex::encode_prefixed(expected_bytes(&p, i, "callData").unwrap())
            );
            if i == 0 {
                let init = alloy_primitives::hex::encode_prefixed(
                    expected_bytes(&p, i, "initCode").unwrap(),
                );
                p.quote["userOps"][i]["userOp"]["initCode"] = json!(init);
                p.quote["paymentInfo"]["initCode"] = json!(init);
            }
            let lower = if i == 0 { 0 } else { now - 1 };
            let upper = now + 300 + i as u64 * 100;
            p.quote["userOps"][i]["lowerBoundTimestamp"] = json!(lower);
            p.quote["userOps"][i]["upperBoundTimestamp"] = json!(upper);
            let raw = user_op_hash(&p.quote["userOps"][i]["userOp"]).unwrap();
            p.quote["userOps"][i]["userOpHash"] = json!(raw);
            p.quote["userOps"][i]["meeUserOpHash"] = json!(mee_hash(raw, lower, upper));
        }
        let mut leaves = (0..3)
            .map(|i| h(&p.quote["userOps"][i], "meeUserOpHash").unwrap())
            .collect::<Vec<_>>();
        leaves.sort();
        p.quote["hash"] = json!(pair(leaves[2], pair(leaves[0], leaves[1])));
        (p, state)
    }
    pub(crate) fn reprice(mut p: Prepared, principal: u64, fee: u64, budget: u64) -> Prepared {
        p.principal_atoms = principal.to_string();
        p.maximum_fee_atoms = fee.to_string();
        p.maximum_source_debit_atoms = (principal + fee).to_string();
        p.budget_atoms = budget.to_string();
        p.trigger["amount"] = json!(p.maximum_source_debit_atoms);
        p.quote["paymentInfo"]["tokenWeiAmount"] = json!(p.maximum_fee_atoms);
        for i in 0..3 {
            p.quote["userOps"][i]["userOp"]["callData"] = json!(
                alloy_primitives::hex::encode_prefixed(expected_bytes(&p, i, "callData").unwrap())
            );
            let raw = user_op_hash(&p.quote["userOps"][i]["userOp"]).unwrap();
            p.quote["userOps"][i]["userOpHash"] = json!(raw);
            p.quote["userOps"][i]["meeUserOpHash"] = json!(mee_hash(
                raw,
                p.quote["userOps"][i]["lowerBoundTimestamp"]
                    .as_u64()
                    .unwrap(),
                p.quote["userOps"][i]["upperBoundTimestamp"]
                    .as_u64()
                    .unwrap()
            ));
        }
        let mut leaves = (0..3)
            .map(|i| h(&p.quote["userOps"][i], "meeUserOpHash").unwrap())
            .collect::<Vec<_>>();
        leaves.sort();
        p.quote["hash"] = json!(pair(leaves[2], pair(leaves[0], leaves[1])));
        p
    }
    pub(crate) fn receipts(p: &Prepared) -> Value {
        let transfer = |from: Address, to: Address, amount: &str, index: u64| json!({"address":TOKEN,"topics":[keccak256("Transfer(address,address,uint256)"),B256::from(evm::word_address(from)),B256::from(evm::word_address(to))],"data":alloy_primitives::hex::encode_prefixed(u(evm::decimal(amount).unwrap())),"logIndex":index});
        let receipts=(0..3).map(|i|{
   let mut logs=vec![];
   if i==0{logs.push(transfer(p.owner,a(&p.quote,"node").unwrap(),&p.maximum_fee_atoms,0));}
   if i==1{logs.push(transfer(p.owner,p.companion,&p.principal_atoms,0));logs.push(transfer(p.companion,p.deposit_address,&p.principal_atoms,1));}
   let mut data=vec![];for word in[u(n(&p.quote["userOps"][i]["userOp"],"nonce").unwrap()),u(U256::from(1)),u(U256::from(5)),u(U256::from(6))]{data.extend_from_slice(&word)}
   logs.push(json!({"address":ENTRY_POINT,"topics":[keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"),p.quote["userOps"][i]["userOpHash"],B256::from(evm::word_address(p.companion)),B256::from(evm::word_address(PAYMASTER))],"data":alloy_primitives::hex::encode_prefixed(data),"logIndex":logs.len()}));
   json!({"transactionHash":B256::repeat_byte(i as u8+1),"blockHash":B256::repeat_byte(i as u8+11),"blockNumber":"10","status":"success","logs":logs})
  }).collect::<Vec<_>>();
        json!({"version":3,"transport":"biconomy-permit","sourceChainId":43114,"quoteHash":p.quote["hash"],"status":"confirmed","found":true,"success":true,"cleanupComplete":true,"receipts":receipts})
    }
    #[test]
    fn confirmed_receipts_require_all_three_bound_operations_and_exact_transfers() {
        let (p, _) = fixture();
        let r = receipts(&p);
        let facts: Value = serde_json::from_str(
            &avalanche_permit_receipt(serde_json::to_string(&p).unwrap(), r.to_string()).unwrap(),
        )
        .unwrap();
        assert_eq!(facts["status"], "confirmed");
        assert_eq!(facts["sourceDebitAtoms"], "9196626");
        let mut incomplete = r.clone();
        incomplete["receipts"].as_array_mut().unwrap().pop();
        let facts: Value = serde_json::from_str(
            &avalanche_permit_receipt(serde_json::to_string(&p).unwrap(), incomplete.to_string())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(facts["status"], "pending");
        assert_eq!(facts["cleanupComplete"], false);
        let mut changed = r.clone();
        changed["receipts"][0]["logs"][0]["data"] = json!(alloy_primitives::hex::encode_prefixed(
            u(U256::from(196627))
        ));
        assert!(
            avalanche_permit_receipt(serde_json::to_string(&p).unwrap(), changed.to_string())
                .is_err()
        );
        let mut changed = r;
        changed["receipts"][1]["logs"][1]["topics"][2] =
            json!(B256::from(evm::word_address(p.owner)));
        assert!(
            avalanche_permit_receipt(serde_json::to_string(&p).unwrap(), changed.to_string())
                .is_err()
        );
    }
    #[test]
    fn cleanup_guard_binds_next_sequence_for_reused_nonce_lane() {
        let (mut p, _) = fixture();
        let old = n(&p.quote["userOps"][1]["userOp"], "nonce").unwrap();
        let current = old + U256::from(2);
        p.quote["userOps"][1]["userOp"]["nonce"] = json!(current.to_string());
        let cleanup =
            alloy_primitives::hex::encode_prefixed(expected_bytes(&p, 2, "callData").unwrap());
        assert!(cleanup.contains(&format!("{:064x}", current + U256::from(1))));
    }
    #[test]
    fn source_runtime_and_execution_nonce_freshness_fail_closed() {
        let (p, state) = fixture();
        for i in 0..3 {
            let mut changed = state.clone();
            changed.user_operation_nonces[i] = "1".into();
            assert!(
                check(
                    &p,
                    p.owner,
                    p.deposit_address,
                    U256::from(9000000),
                    U256::from(10000000),
                    &changed,
                    state.observed_at
                )
                .is_err()
            );
        }
        let mut changed = state.clone();
        changed
            .contract_code_hashes
            .insert("factory".into(), B256::repeat_byte(9));
        assert!(
            check(
                &p,
                p.owner,
                p.deposit_address,
                U256::from(9000000),
                U256::from(10000000),
                &changed,
                state.observed_at
            )
            .is_err()
        );
    }
    #[test]
    fn measured_unsigned_root_reconstructs_from_operations() {
        let (p, _) = fixture();
        assert_eq!(
            format!("{:#x}", checked_root(&p.quote).unwrap()),
            p.quote["hash"].as_str().unwrap()
        );
    }
    #[test]
    fn independent_viem_permit_digest() {
        let (p, _) = fixture();
        let hash = permit_digest(
            p.owner,
            p.companion,
            U256::from(9196626),
            U256::ZERO,
            h(&p.quote, "hash").unwrap(),
        );
        assert_eq!(
            format!("{hash:#x}"),
            "0x3f6251f44f70a912a17068c80027a4c34137c5be9f4e8623f51f9fe7a5f77762"
        );
    }
    #[test]
    fn measured_operations_bind_full_budget_and_destinations() {
        let (p, state) = fixture();
        assert!(
            check(
                &p,
                p.owner,
                p.deposit_address,
                U256::from(9000000),
                U256::from(10000000),
                &state,
                state.observed_at
            )
            .is_ok()
        );
    }
    #[test]
    fn changed_economic_and_execution_terms_are_rejected() {
        let (p, state) = fixture();
        for field in [
            "owner",
            "token",
            "depositAddress",
            "refundOwner",
            "companion",
            "meeVersion",
            "originAsset",
            "maximumSourceDebitAtoms",
            "maximumFeeAtoms",
            "permitNonce",
            "budgetAtoms",
        ] {
            let mut v = serde_json::to_value(&p).unwrap();
            v[field] = json!(if field.ends_with("Atoms") || field == "permitNonce" {
                "1"
            } else {
                "0x1111111111111111111111111111111111111111"
            });
            if let Ok(changed) = serde_json::from_value::<Prepared>(v) {
                assert!(
                    check(
                        &changed,
                        p.owner,
                        p.deposit_address,
                        U256::from(9000000),
                        U256::from(10000000),
                        &state,
                        state.observed_at
                    )
                    .is_err(),
                    "{field}"
                );
            }
        }
        for i in 0..3 {
            for field in [
                "callData",
                "initCode",
                "nonce",
                "maxFeePerGas",
                "paymasterAndData",
            ] {
                let mut changed = p.clone();
                changed.quote["userOps"][i]["userOp"][field] =
                    json!(if field == "nonce" || field == "maxFeePerGas" {
                        "1"
                    } else {
                        "0x00"
                    });
                assert!(
                    check(
                        &changed,
                        p.owner,
                        p.deposit_address,
                        U256::from(9000000),
                        U256::from(10000000),
                        &state,
                        state.observed_at
                    )
                    .is_err()
                );
            }
        }
        let mut state = state;
        state.permit_nonce = "1".into();
        assert!(
            check(
                &p,
                p.owner,
                p.deposit_address,
                U256::from(9000000),
                U256::from(10000000),
                &state,
                state.observed_at
            )
            .is_err()
        );
    }
}
