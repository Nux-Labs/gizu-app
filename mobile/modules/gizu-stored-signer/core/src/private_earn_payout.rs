//! Separate authorization for investing existing private Monad USDC. Platform
//! code supplies authenticated balance evidence and an encrypted journal
//! reservation; neither evidence is accepted directly from JavaScript.
use crate::{SignerError, address, earn_distribution::EarnDistribution};
use alloy_primitives::{Address, B256, U256, keccak256};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use zeroize::Zeroizing;

const SOURCE_ASSET: &str = crate::swap::pins::PRIVATE_USDC_ASSET;
const DESTINATION_ASSET: &str = "nep141:hood-0x5fc5360d0400a0fd4f2af552add042d716f1d168.omft.near";
const DESTINATION_TOKEN: &str = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const ETHEREUM_ASSET: &str = "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near";
const ETHEREUM_TOKEN: &str = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
fn destination(
    profile: u64,
) -> Result<(&'static str, &'static str, &'static str, &'static str), SignerError> {
    match profile {
        1 => Ok((ETHEREUM_ASSET, ETHEREUM_TOKEN, "Ethereum", "USDC")),
        4663 => Ok((DESTINATION_ASSET, DESTINATION_TOKEN, "Robinhood", "USDG")),
        _ => invalid(),
    }
}

/// Trusted platform passes the compiled policy independently of the backend and signed catalog.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PayoutRuntime {
    execution_policy_id: String,
    chain_id: u64,
    family: String,
    actions: Vec<String>,
    maximum_provider_fee_bps: u32,
    payout_asset: PayoutAsset,
    gas_asset: Option<Value>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PayoutAsset {
    chain_id: u64,
    address: String,
    asset_id: String,
    symbol: String,
    decimals: u32,
    fee_route: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VaultTerms {
    version: u8,
    vault_ref: Value,
    journey_id: String,
    wallet_generation: String,
    intent_id: String,
    maximum_provider_fee_bps: u32,
    proposal: Value,
}
pub(crate) struct VaultPayoutContext {
    pub(crate) row: Value,
    pub(crate) split: Value,
    pub(crate) decimals: u32,
    pub(crate) address: String,
    pub(crate) route: String,
    pub(crate) name: &'static str,
    pub(crate) fee_cap: u32,
    pub(crate) token: Address,
    pub(crate) asset: String,
    pub(crate) symbol: String,
}
impl VaultPayoutContext {
    pub(crate) fn load(
        registry: String,
        saved: String,
        runtime: String,
        terms: String,
    ) -> Result<(Self, String), SignerError> {
        crate::earn_vault::validate_saved_earn_vault(saved.clone())?;
        let row: Value = parse(&saved)?;
        let verified: Value = parse(&crate::earn_vault::resolve_sealed_earn_vault(
            registry,
            row["vaultRef"].to_string(),
        )?)?;
        Self::from_verified(row, &verified, &runtime, &terms)
    }
    pub(crate) fn from_verified(
        row: Value,
        verified: &Value,
        runtime: &str,
        terms: &str,
    ) -> Result<(Self, String), SignerError> {
        crate::earn_vault::validate_saved_earn_vault(row.to_string())?;
        let r: PayoutRuntime = parse(runtime)?;
        let t: VaultTerms = parse(terms)?;
        let d = &row["descriptor"];
        let chain = r.chain_id;
        let name = match chain {
            1 => "Ethereum",
            4663 => "Robinhood",
            143 => "Monad",
            8453 => "Base",
            42161 => "Arbitrum",
            43114 => "Avalanche",
            _ => return invalid(),
        };
        let pin = r.payout_asset;
        let token = addr(&pin.address)?;
        if pin.chain_id != chain
            || pin.fee_route.is_empty()
            || pin.fee_route.len() > 128
            || !pin
                .fee_route
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            return invalid();
        }
        let p = &t.proposal;
        let budget = decimal(text(&row, "distributionBudgetAtoms")?)?;
        let source = p["kind"] == "sourceFundingV3";
        let allocated = if source {
            if p["sourceAccountIndex"] != 1 || !p["investmentSlot"].is_null() {
                return invalid();
            }
            decimal(text(p, "budgetAtoms")?)?
        } else {
            if p["distribution"] != row["distribution"]
                || p["leg"]
                    != format!(
                        "invest:{}",
                        row["investmentSlot"]
                            .as_u64()
                            .ok_or(SignerError::InvalidInput)?
                    )
            {
                return invalid();
            }
            decimal(text(p, "creditedAtoms")?)?
                .checked_add(decimal(text(p, "splitOffsetAtoms")?)?)
                .ok_or(SignerError::InvalidInput)?
        };
        if verified["descriptor"] != *d
            || verified["bodyHash"] != row["registryBodyHash"]
            || verified["policy"] != row["executionPolicy"]
            || row["depositFinished"] == true
            || row["depositAbandoned"] == true
            || d["chainId"] != chain
            || d["family"] != r.family
            || d["executionPolicyId"] != r.execution_policy_id
            || r.actions.iter().all(|a| a != "private-payout")
            || !row["executionPolicy"]["actions"]
                .as_array()
                .is_some_and(|xs| xs.iter().any(|v| v == "private-payout"))
            || t.version != 3
            || row["walletGeneration"] != t.wallet_generation
            || row["intentId"] != t.intent_id
            || t.vault_ref != row["vaultRef"]
            || row["depositJourneyId"] != t.journey_id
            || r.maximum_provider_fee_bps > 100
            || t.maximum_provider_fee_bps > r.maximum_provider_fee_bps
            || d["asset"]["decimals"] != pin.decimals
            || d["asset"]["assetId"] != pin.asset_id
            || d["asset"]["symbol"] != pin.symbol
            || addr(text(&d["asset"], "address")?)? != token
            || p["profileChainId"] != chain
            || p["cycleIndex"] != row["cycleIndex"]
            || allocated > budget
        {
            return invalid();
        }
        let mut proposal = p.clone();
        let split = proposal
            .as_object_mut()
            .ok_or(SignerError::InvalidInput)?
            .remove("suballocation")
            .unwrap_or(Value::Null);
        let mut selected = pin;
        if source && !split.is_null() {
            return invalid();
        }
        if !source && (!split.is_null() || !row["gasReserve"].is_null()) {
            let reserve = &row["gasReserve"];
            if split.as_object().is_none_or(|o| o.len() != 3)
                || !matches!(
                    split["purpose"].as_str(),
                    Some("gas-reserve" | "vault-underlying")
                )
                || split["distributionBudgetAtoms"] != row["distributionBudgetAtoms"]
                || split["slotGasInputUsdcAtoms"] != reserve["slotGasInputUsdcAtoms"]
                || decimal(text(&split, "slotGasInputUsdcAtoms")?)?.is_zero()
            {
                return invalid();
            }
            let gas = r.gas_asset.ok_or(SignerError::InvalidInput)?;
            if gas != reserve["gasAsset"] || gas["chainId"] != chain {
                return invalid();
            }
            let mut asset = gas.clone();
            let fields = asset.as_object_mut().ok_or(SignerError::InvalidInput)?;
            let kind = fields.remove("kind");
            let delivery = fields.remove("delivery");
            let g: PayoutAsset =
                serde_json::from_value(asset).map_err(|_| SignerError::InvalidInput)?;
            let address = addr(&g.address)?;
            let native = kind == Some(json!("native"))
                && delivery == Some(json!("direct-native"))
                && address.is_zero()
                && g.decimals == 18;
            let token = kind == Some(json!("erc20"))
                && delivery == Some(json!("erc20-transfer"))
                && !address.is_zero();
            if !(native || token)
                || g.asset_id.is_empty()
                || g.symbol.is_empty()
                || g.fee_route.is_empty()
                || g.decimals > 36
            {
                return invalid();
            }
            if split["purpose"] == "gas-reserve" {
                selected = g;
            }
        }
        let token = addr(&selected.address)?;
        Ok((
            Self {
                row,
                split,
                decimals: selected.decimals,
                address: selected.address,
                route: selected.fee_route,
                name,
                fee_cap: t.maximum_provider_fee_bps,
                token,
                asset: selected.asset_id,
                symbol: selected.symbol,
            },
            proposal.to_string(),
        ))
    }
    pub(crate) fn amount(
        &self,
        distribution: &EarnDistribution,
        slot: usize,
        credit: U256,
        offset: U256,
    ) -> Result<U256, SignerError> {
        if self.split.is_null() {
            return Ok(distribution.allocations(credit, offset)?[slot]);
        }
        let (gas, underlying) = distribution.gas_split(
            slot,
            decimal(text(&self.split, "distributionBudgetAtoms")?)?,
            decimal(text(&self.split, "slotGasInputUsdcAtoms")?)?,
            offset,
            credit,
        )?;
        let value = if self.split["purpose"] == "gas-reserve" {
            gas
        } else {
            underlying
        };
        if value.is_zero() {
            return invalid();
        }
        Ok(value)
    }
    fn child_suffix(&self) -> &str {
        match self.split["purpose"].as_str() {
            Some("gas-reserve") => "_gas",
            Some("vault-underlying") => "_underlying",
            _ => "",
        }
    }
    pub(crate) fn validate_journal(
        &self,
        j: &Value,
        op: &str,
        revision: u64,
    ) -> Result<(), SignerError> {
        if j["suballocation"] != self.split
            || j["walletGeneration"].as_str().is_none()
            || j["walletGeneration"] != self.row["walletGeneration"]
            || j["intentId"].as_str().is_none()
            || j["intentId"] != self.row["intentId"]
            || j["vaultRef"] != self.row["vaultRef"]
            || j["journeyId"] != self.row["depositJourneyId"]
            || j["cycleIndex"] != self.row["cycleIndex"]
            || j["investmentSlot"] != self.row["investmentSlot"]
            || j["operationId"] != op
            || j["revision"] != revision
        {
            return invalid();
        }
        Ok(())
    }
    pub(crate) fn review(&self) -> String {
        format!(
            "Wallet generation {} · intent {} · Vault {} · descriptor {} · registry {} · journey {} · cycle {} · slot {} · maximum provider fee {} bps · suballocation {}",
            self.row["walletGeneration"],
            self.row["intentId"],
            self.row["vaultRef"]["vaultId"],
            self.row["vaultRef"]["descriptorHash"],
            self.row["vaultRef"]["registryRevision"],
            self.row["depositJourneyId"],
            self.row["cycleIndex"],
            self.row["investmentSlot"],
            self.fee_cap,
            self.split
        )
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Source {
    kind: String,
    profile_chain_id: u64,
    cycle_index: u32,
    address: String,
    amount_atoms: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Proposal {
    #[serde(default, deserialize_with = "explicit_version")]
    version: Option<u8>,
    kind: String,
    operation_id: String,
    revision: u64,
    profile_chain_id: u64,
    cycle_index: u32,
    distribution: Option<EarnDistribution>,
    leg: String,
    split_offset_atoms: String,
    credited_atoms: String,
    amount_atoms: String,
    expected_signer: String,
    expected_recipient: String,
    minimum_destination_atoms: String,
    source: Source,
    deadline_ms: u64,
}
// Omission preserves legacy decoding; an explicitly supplied version must be an integer.
fn explicit_version<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u8>, D::Error> {
    u8::deserialize(deserializer).map(Some)
}
fn invalid<T>() -> Result<T, SignerError> {
    Err(SignerError::InvalidInput)
}
fn parse<T: serde::de::DeserializeOwned>(s: &str) -> Result<T, SignerError> {
    if s.len() > 262144 {
        return invalid();
    }
    serde_json::from_str(s).map_err(|_| SignerError::InvalidInput)
}
fn decimal(s: &str) -> Result<U256, SignerError> {
    if s.is_empty()
        || s.len() > 78
        || (s.len() > 1 && s.starts_with('0'))
        || !s.bytes().all(|c| c.is_ascii_digit())
    {
        return invalid();
    }
    U256::from_str_radix(s, 10).map_err(|_| SignerError::InvalidInput)
}
fn clock() -> Result<u64, SignerError> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| SignerError::InvalidInput)?
        .as_millis()
        .try_into()
        .map_err(|_| SignerError::InvalidInput)
}
fn addr(s: &str) -> Result<Address, SignerError> {
    s.parse().map_err(|_| SignerError::InvalidInput)
}
fn text<'a>(v: &'a Value, k: &str) -> Result<&'a str, SignerError> {
    v[k].as_str().ok_or(SignerError::InvalidInput)
}
fn timestamp(v: &Value, k: &str) -> Result<u64, SignerError> {
    v[k].as_u64().ok_or(SignerError::InvalidInput)
}
fn source_key(seed: &[u8; 64], source: &Source) -> Result<bip32::XPrv, SignerError> {
    match source.kind.as_str() {
        "swap" if source.profile_chain_id == 0 && source.cycle_index == 0 => {
            crate::roles::derive_key(seed, 2)
        }
        "earn" => crate::earn_cycle_key(seed, source.profile_chain_id, source.cycle_index, 2),
        _ => invalid(),
    }
}
// Quote providers may append fee metadata, but this route permits no app fee.
fn no_application_fees(v: &Value) -> Result<(), SignerError> {
    if let Some(fees) = v.get("appFees")
        && fees.as_array().is_none_or(|fees| !fees.is_empty())
    {
        return invalid();
    }
    for field in [
        "integratorFeeBps",
        "applicationFeeAtoms",
        "feeBps",
        "integratorFee",
        "integratorFeeShare",
    ] {
        if let Some(fee) = v.get(field)
            && fee != &json!(0)
            && fee != &json!("0")
        {
            return invalid();
        }
    }
    Ok(())
}
fn private_route_fees(prepared: &Value, route: &str) -> Result<String, SignerError> {
    let rows = [
        prepared,
        &prepared["quoteResponse"],
        &prepared["quoteResponse"]["quote"],
        &prepared["quoteResponse"]["quoteRequest"],
    ];
    let Some(policy) = prepared.get("feePolicy") else {
        for row in rows {
            no_application_fees(row)?;
        }
        if prepared
            .get("providerFeeBps")
            .is_some_and(|v| v != &json!(0))
        {
            return invalid();
        }
        return Ok("Provider fee 0 bps. Gizu/integrator fee 0.".into());
    };
    let total = prepared["providerFeeBps"]
        .as_u64()
        .filter(|v| *v <= 100)
        .ok_or(SignerError::InvalidInput)? as u32;
    let review = crate::earn_fees::review(Some(&policy.to_string()), route, Some(total))?;
    let sorted = |value: &Value| -> Result<Vec<Value>, SignerError> {
        let mut fees = value.as_array().ok_or(SignerError::InvalidInput)?.clone();
        fees.sort_by_key(|fee| fee["recipient"].as_str().unwrap_or_default().to_string());
        Ok(fees)
    };
    let expected = sorted(&policy["appFees"])?;
    let echo = &prepared["quoteResponse"]["quoteRequest"];
    if sorted(echo.get("appFees").unwrap_or(&json!([])))? != expected
        || echo.get("referral").unwrap_or(&Value::Null) != &policy["referral"]
    {
        return invalid();
    }
    for row in rows {
        if let Some(fees) = row.get("appFees")
            && sorted(fees)? != expected
        {
            return invalid();
        }
        if row.get("feeBps").is_some_and(|v| v != &json!(total)) {
            return invalid();
        }
        for field in [
            "integratorFeeBps",
            "applicationFeeAtoms",
            "integratorFee",
            "integratorFeeShare",
        ] {
            if row
                .get(field)
                .is_some_and(|v| v != &json!(0) && v != &json!("0"))
            {
                return invalid();
            }
        }
    }
    Ok(review)
}
struct State {
    vault: Option<VaultPayoutContext>,
    proposal: Proposal,
    proposal_hash: B256,
    slot: u32,
    recipient: Address,
    seed: Option<Zeroizing<[u8; 64]>>,
    started: Instant,
    lifetime: Duration,
    expires: u64,
    payload: Option<String>,
    evidence: Option<String>,
    review_hash: Option<String>,
    approved: bool,
}
fn live(s: &mut State) -> Result<(), SignerError> {
    if s.seed.is_none() || s.started.elapsed() >= s.lifetime || clock()? >= s.expires {
        s.seed = None;
        s.approved = false;
        return Err(SignerError::Expired);
    }
    Ok(())
}
#[derive(uniffi::Object)]
pub struct PrivateEarnPayoutOperation {
    state: Mutex<State>,
}
#[uniffi::export]
impl PrivateEarnPayoutOperation {
    #[uniffi::constructor]
    pub fn new(proposal: String, entropy: Vec<u8>) -> Result<Arc<Self>, SignerError> {
        Self::construct(proposal, entropy, None)
    }
    #[uniffi::constructor]
    pub fn new_v3(
        registry_json: String,
        saved_row_json: String,
        runtime_json: String,
        terms_json: String,
        entropy: Vec<u8>,
    ) -> Result<Arc<Self>, SignerError> {
        let entropy = Zeroizing::new(entropy);
        let (vault, proposal) =
            VaultPayoutContext::load(registry_json, saved_row_json, runtime_json, terms_json)?;
        Self::construct(proposal, entropy.to_vec(), Some(vault))
    }
    pub fn prepare(
        &self,
        prepared_json: String,
        balance_json: String,
        journal_evidence: String,
    ) -> Result<String, SignerError> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        live(&mut s)?;
        if s.payload.is_some() {
            return invalid();
        }
        let now = clock()?;
        let p: Value = parse(&prepared_json)?;
        let b: Value = parse(&balance_json)?;
        let j: Value = parse(&journal_evidence)?;
        let c = addr(&s.proposal.source.address)?;
        let debit = decimal(&s.proposal.amount_atoms)?;
        let balance_time = timestamp(&b, "timestampMs")?;
        let (destination_asset, destination_token, destination_name, destination_symbol) =
            if let Some(v) = &s.vault {
                v.validate_journal(&j, &s.proposal.operation_id, s.proposal.revision)?;
                let mut allocation = json!({"cycleIndex":v.row["cycleIndex"],"journeyId":v.row["depositJourneyId"],"leg":s.proposal.leg,"distribution":v.row["distribution"]});
                if !v.split.is_null() {
                    allocation["suballocation"] = v.split.clone();
                }
                if p["version"] != 3
                    || p["profileChainId"] != s.proposal.profile_chain_id
                    || p["vaultBinding"] != v.row["vaultRef"]
                    || p["allocation"] != allocation
                    || p.get("feePolicy").is_none()
                    || p["providerFeeBps"]
                        .as_u64()
                        .is_none_or(|bps| bps > u64::from(v.fee_cap))
                {
                    return invalid();
                }
                (
                    v.asset.as_str(),
                    v.address.as_str(),
                    v.name,
                    v.symbol.as_str(),
                )
            } else {
                destination(s.proposal.profile_chain_id)?
            };
        if addr(text(&b, "confidentialAddress")?)? != c
            || b["assetId"] != SOURCE_ASSET
            || b["authenticated"] != true
            || b["operationScoped"] != false
            || balance_time > now + 5000
            || now.saturating_sub(balance_time) > 60000
            || decimal(text(&b, "available")?)? < debit
        {
            return invalid();
        }
        let observed = timestamp(&p, "observedAtMs")?;
        let expires = timestamp(&p, "expiresAtMs")?;
        if p["operationId"]
            != format!(
                "{}_{}{}",
                s.proposal.operation_id,
                s.slot,
                s.vault.as_ref().map_or("", |v| v.child_suffix())
            )
            || addr(text(&p, "confidentialAccount")?)? != c
            || addr(text(&p, "destinationRecipient")?)? != s.recipient
            || p["amountAtoms"] != s.proposal.amount_atoms
            || p["assetId"] != SOURCE_ASSET
            || p["destinationAssetId"] != destination_asset
            || p["destinationChainId"] != s.proposal.profile_chain_id
            || addr(text(&p, "destinationToken")?)? != addr(destination_token)?
            || (s.proposal.version == Some(2)
                && (p["version"] != 2 || p["profileChainId"] != s.proposal.profile_chain_id))
            || (s.proposal.version.is_none()
                && (p.get("version").is_some() || p.get("profileChainId").is_some()))
            || observed > now
            || now - observed > 60000
            || expires <= now
            || expires > now + 60000
            || p["intent"]["standard"] != "erc191"
        {
            return invalid();
        }
        let route = s.vault.as_ref().map(|v| v.route.as_str()).unwrap_or(
            if s.proposal.profile_chain_id == 1 {
                "payoutEthereum"
            } else {
                "payoutRobinhood"
            },
        );
        let fee_review = private_route_fees(&p, route)?;
        let request: crate::swap::aurora::QuoteRequest =
            serde_json::from_value(p["quoteRequest"].clone())
                .map_err(|_| SignerError::InvalidInput)?;
        let expected = crate::swap::aurora::QuoteRequest::payout(
            c,
            s.recipient,
            SOURCE_ASSET,
            destination_asset,
            debit,
        );
        if request != expected {
            return invalid();
        }
        let echoed = &p["quoteResponse"]["quoteRequest"];
        if echoed["dry"] != false || echoed["slippageTolerance"] != 100 {
            return invalid();
        }
        let quote = crate::swap::aurora::check_quote(&request, &p["quoteResponse"], now)?;
        if quote.amount_in != debit
            || (s.vault.is_none() && quote.min_amount_out > debit)
            || quote.min_amount_out < decimal(&s.proposal.minimum_destination_atoms)?
            || p["minimumDestinationAtoms"] != quote.min_amount_out.to_string()
        {
            return invalid();
        }
        let payload = text(&p["intent"], "payload")?.to_string();
        if payload.len() > 8000 {
            return invalid();
        }
        let token = crate::swap::aurora::private_token_id(&payload, SOURCE_ASSET)?;
        let nonce = crate::earn_payout::strict_private_transfer(
            &payload,
            &s.proposal.source.address,
            &quote.deposit_address,
            &token,
            &s.proposal.amount_atoms,
            expires.min(s.expires).min(quote.deadline_ms),
            now,
        )?;
        let message: Value = parse(&payload)?;
        let payload_deadline = chrono::DateTime::parse_from_rfc3339(text(&message, "deadline")?)
            .map_err(|_| SignerError::InvalidInput)?
            .timestamp_millis() as u64;
        let hash = format!("{:#x}", keccak256(payload.as_bytes()));
        let reservation = text(&j, "reservationId")?;
        if j["nonce"] != nonce
            || j["payloadHash"] != hash
            || j["unresolved"] != false
            || reservation.len() != 66
            || !reservation.starts_with("0x")
            || !reservation[2..].bytes().all(|b| b.is_ascii_hexdigit())
            || decimal(text(&j, "reservedAtoms")?)? < debit
        {
            return invalid();
        }
        let minimum_review = if let Some(v) = &s.vault {
            format!(
                "Guaranteed minimum {} {} atoms ({} decimals). Private Base USDC debit {} atoms (6 decimals).",
                quote.min_amount_out, v.symbol, v.decimals, debit
            )
        } else {
            format!(
                "Guaranteed minimum {} atoms; maximum route deduction {} atoms, inside the private input budget.",
                quote.min_amount_out,
                debit - quote.min_amount_out
            )
        };
        let review = format!(
            "INVEST EXISTING PRIVATE FUNDS IN EARN\nFunding operation {} · revision {}\nExisting private Monad USDC source {} · {} chain {} cycle {} · selected budget {} atoms\nTarget {} chain {} · vault investment wallets in cycle {}\n{}\nExact {} allocation {} atoms · prior source offset {} atoms\nDestination investment wallet {} · {} {}\n{}\n{}\nAdvanced confidentiality · exact ERC191 payload {} · local nonce reservation {}\nSigning authorizes this private investment payout; it does not confirm destination receipt or vault deposit. Uncertain submissions stay reserved.",
            s.proposal.operation_id,
            s.proposal.revision,
            s.proposal.source.address,
            s.proposal.source.kind,
            s.proposal.source.profile_chain_id,
            s.proposal.source.cycle_index,
            s.proposal.credited_atoms,
            destination_name,
            s.proposal.profile_chain_id,
            s.proposal.cycle_index,
            s.proposal
                .distribution
                .as_ref()
                .map(EarnDistribution::review)
                .unwrap_or_else(|| "Legacy split: hold=floor10%, invest=remainder90%".into()),
            s.proposal.leg,
            s.proposal.amount_atoms,
            s.proposal.split_offset_atoms,
            s.recipient,
            destination_symbol,
            destination_token,
            minimum_review,
            fee_review,
            hash,
            reservation
        );
        let review = if let Some(v) = &s.vault {
            format!(
                "{}\n{}",
                review.replace("Existing private Monad USDC", "Existing private Base USDC"),
                v.review()
            )
        } else {
            review
        };
        s.review_hash = Some(format!(
            "{:#x}",
            keccak256(
                [
                    review.as_bytes(),
                    s.proposal_hash.as_slice(),
                    prepared_json.as_bytes(),
                    balance_json.as_bytes(),
                    journal_evidence.as_bytes()
                ]
                .concat()
            )
        ));
        s.expires = s
            .expires
            .min(expires)
            .min(quote.deadline_ms)
            .min(payload_deadline)
            .min(balance_time + 60000)
            .min(observed + 60000);
        s.payload = Some(payload);
        s.evidence = Some(journal_evidence);
        Ok(review)
    }
    pub fn review_hash(&self) -> Result<String, SignerError> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        live(&mut s)?;
        s.review_hash.clone().ok_or(SignerError::InvalidInput)
    }
    pub fn approve(&self, review_hash: String) -> Result<(), SignerError> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        live(&mut s)?;
        if s.approved || s.review_hash.as_ref() != Some(&review_hash) {
            return invalid();
        }
        s.approved = true;
        Ok(())
    }
    pub fn sign(&self, journal_evidence: String) -> Result<String, SignerError> {
        let mut s = self.state.lock().map_err(|_| SignerError::CryptoFailed)?;
        live(&mut s)?;
        if !s.approved {
            return invalid();
        }
        if s.evidence.as_ref() != Some(&journal_evidence) {
            if s.vault.is_some() {
                s.seed = None;
                s.approved = false;
            }
            return invalid();
        }
        let seed = s.seed.take().ok_or(SignerError::Expired)?;
        s.approved = false;
        let key = source_key(&seed, &s.proposal.source)?;
        let payload = s.payload.as_ref().ok_or(SignerError::InvalidInput)?;
        let signature =
            crate::swap::evm::sign(&key, crate::swap::evm::personal_hash(payload.as_bytes()))?;
        Ok(json!({"standard":"erc191","payload":payload,"signature":crate::swap::aurora::encode_signature(&signature)}).to_string())
    }
    pub fn invalidate(&self) {
        if let Ok(mut s) = self.state.lock() {
            s.seed = None;
            s.approved = false;
        }
    }
}

impl PrivateEarnPayoutOperation {
    fn construct(
        proposal: String,
        entropy: Vec<u8>,
        vault: Option<VaultPayoutContext>,
    ) -> Result<Arc<Self>, SignerError> {
        let p: Proposal = parse(&proposal)?;
        let now = clock()?;
        if p.kind != "privateEarnPayout"
            || p.revision == 0
            || (if vault.is_some() {
                p.version != Some(3)
            } else {
                !matches!(
                    (p.version, p.profile_chain_id),
                    (None, 4663) | (Some(2), 1 | 4663)
                )
            })
            || p.operation_id.is_empty()
            || p.operation_id.len() > 96
            || !p
                .operation_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
            || p.deadline_ms <= now
            || p.deadline_ms > now + 60000
        {
            return invalid();
        }
        let slot = match &p.distribution {
            Some(plan) => plan.slot(&p.leg)?,
            None if p.version == Some(2) && p.profile_chain_id == 1 => match p.leg.as_str() {
                "hold" => 0,
                "invest" => 1,
                _ => return invalid(),
            },
            None => return invalid(),
        };
        // The fixed historical 10/90 policy uses the same checked cumulative arithmetic,
        // while its recipients retain their original role keys rather than distribution keys.
        let legacy: EarnDistribution = parse(r#"{"version":1,"weightsBps":[1000,9000]}"#)?;
        let allocation = p.distribution.as_ref().unwrap_or(&legacy);
        let credit = decimal(&p.credited_atoms)?;
        let debit = decimal(&p.amount_atoms)?;
        if credit.is_zero()
            || decimal(&p.minimum_destination_atoms)?.is_zero()
            || (vault.is_none() && decimal(&p.minimum_destination_atoms)? > debit)
            || decimal(&p.source.amount_atoms)? != credit
            || match &vault {
                Some(v) => v.amount(
                    allocation,
                    slot as usize,
                    credit,
                    decimal(&p.split_offset_atoms)?,
                )?,
                None => {
                    allocation.allocations(credit, decimal(&p.split_offset_atoms)?)?[slot as usize]
                }
            } != debit
        {
            return invalid();
        }
        let seed = crate::roles::seed_from_entropy(entropy)?;
        let signer = addr(&address(
            source_key(&seed, &p.source)?.private_key().verifying_key(),
        ))?;
        let recipient = addr(&address(
            (if p.distribution.is_some() {
                crate::earn_distribution::earn_investment_key(
                    &seed,
                    p.profile_chain_id,
                    p.cycle_index,
                    Some(slot),
                )?
            } else {
                crate::earn_cycle_key(&seed, p.profile_chain_id, p.cycle_index, slot as u8)?
            })
            .private_key()
            .verifying_key(),
        ))?;
        if addr(&p.source.address)? != signer
            || addr(&p.expected_signer)? != signer
            || addr(&p.expected_recipient)? != recipient
        {
            return invalid();
        }
        let expires = p.deadline_ms;
        Ok(Arc::new(Self {
            state: Mutex::new(State {
                vault,
                proposal: p,
                proposal_hash: keccak256(proposal.as_bytes()),
                slot,
                recipient,
                seed: Some(seed),
                started: Instant::now(),
                lifetime: Duration::from_millis(expires - now),
                expires,
                payload: None,
                evidence: None,
                review_hash: None,
                approved: false,
            }),
        }))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};

    fn fixture(kind: &str, chain: u64, cycle: u32) -> (Value, Value, Value, Value) {
        let seed = crate::roles::seed_from_entropy(vec![0; 32]).unwrap();
        let source = Source {
            kind: kind.into(),
            profile_chain_id: chain,
            cycle_index: cycle,
            address: String::new(),
            amount_atoms: "1000001".into(),
        };
        let c = address(
            source_key(&seed, &source)
                .unwrap()
                .private_key()
                .verifying_key(),
        );
        let r =
            crate::derive_earn_distribution_addresses(vec![0; 32], 4663, 7, 2).unwrap()[0].clone();
        let now = clock().unwrap();
        let expiry = now + 30000;
        let deadline = crate::swap::aurora::iso_string(expiry);
        let nonce = STANDARD.encode([9; 32]);
        let token = format!("imt:{}:{SOURCE_ASSET}", "ab".repeat(32));
        let payload = json!({"signer_id":c.to_lowercase(),"verifying_contract":"intents.far","nonce":nonce,"deadline":deadline,"intents":[{"intent":"transfer","receiver_id":"deposit","tokens":{token:"370001"}}]}).to_string();
        let proposal = json!({"kind":"privateEarnPayout","operationId":"private_source_1","revision":1,"profileChainId":4663,"cycleIndex":7,"distribution":{"version":1,"weightsBps":[3700,6300]},"leg":"invest:0","splitOffsetAtoms":"2","creditedAtoms":"1000001","amountAtoms":"370001","expectedSigner":c,"expectedRecipient":r,"minimumDestinationAtoms":"350000","source":{"kind":kind,"profileChainId":chain,"cycleIndex":cycle,"address":c,"amountAtoms":"1000001"},"deadlineMs":now+45000});
        let req = crate::swap::aurora::QuoteRequest::payout(
            c.parse().unwrap(),
            r.parse().unwrap(),
            SOURCE_ASSET,
            DESTINATION_ASSET,
            U256::from(370001),
        );
        let prepared = json!({"operationId":"private_source_1_0","confidentialAccount":c,"destinationRecipient":r,"destinationToken":DESTINATION_TOKEN,"destinationChainId":4663,"assetId":SOURCE_ASSET,"destinationAssetId":DESTINATION_ASSET,"amountAtoms":"370001","minimumDestinationAtoms":"350000","observedAtMs":now,"expiresAtMs":expiry,"quoteRequest":req,"quoteResponse":{"quoteRequest":req,"signature":"provider","quote":{"depositAddress":"deposit","amountIn":"370001","amountOut":"360000","minAmountOut":"350000","deadline":deadline}},"intent":{"standard":"erc191","payload":payload}});
        let balance = json!({"confidentialAddress":c,"assetId":SOURCE_ASSET,"available":"1000001","timestampMs":now,"authenticated":true,"operationScoped":false});
        let journal = json!({"nonce":nonce,"payloadHash":format!("{:#x}",keccak256(payload.as_bytes())),"reservationId":format!("0x{}","b".repeat(64)),"reservedAtoms":"370001","unresolved":false});
        (proposal, prepared, balance, journal)
    }
    fn operation(p: &Value) -> Arc<PrivateEarnPayoutOperation> {
        PrivateEarnPayoutOperation::new(p.to_string(), vec![0; 32]).unwrap()
    }
    fn ethereum_fixture() -> (Value, Value, Value, Value) {
        let (mut p, mut q, b, j) = fixture("swap", 0, 0);
        let recipient =
            crate::derive_earn_distribution_addresses(vec![0; 32], 1, 7, 2).unwrap()[0].clone();
        let asset = "nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near";
        p["version"] = json!(2);
        p["profileChainId"] = json!(1);
        p["expectedRecipient"] = json!(recipient);
        q["version"] = json!(2);
        q["profileChainId"] = json!(1);
        q["destinationChainId"] = json!(1);
        q["destinationRecipient"] = json!(recipient);
        q["destinationToken"] = json!("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");
        q["destinationAssetId"] = json!(asset);
        for field in ["quoteRequest", "quoteResponse"] {
            let request = if field == "quoteRequest" {
                &mut q[field]
            } else {
                &mut q[field]["quoteRequest"]
            };
            request["recipient"] = json!(recipient);
            request["destinationAsset"] = json!(asset);
        }
        (p, q, b, j)
    }
    #[test]
    fn v3_private_payout_reconstructs_each_pinned_asset_and_rejects_switched_reservations() {
        for (chain, alternate) in [
            (1, false),
            (4663, false),
            (143, false),
            (8453, false),
            (42161, false),
            (43114, false),
            (43114, true),
            (8453, true),
        ] {
            let (mut p, mut q, b, mut j) = fixture("swap", 0, 0);
            let recipient = crate::derive_earn_distribution_addresses(vec![0; 32], chain, 7, 2)
                .unwrap()[0]
                .clone();
            let (asset, token, symbol) = match chain {
                1 => (ETHEREUM_ASSET, ETHEREUM_TOKEN.to_string(), "USDC"),
                4663 => (DESTINATION_ASSET, DESTINATION_TOKEN.to_string(), "USDG"),
                _ => {
                    let pin = crate::swap::pins::funding_source(chain).unwrap();
                    (pin.origin_asset, pin.usdc.to_checksum(None), "USDC")
                }
            };
            // A synthetic second tuple exercises independent precisions without adding a provider pin.
            let (asset, token, symbol, decimals) = if alternate {
                q["quoteResponse"]["quote"]["minAmountOut"] = json!("350000000000000000");
                q["quoteResponse"]["quote"]["amountOut"] = json!("360000000000000000");
                q["minimumDestinationAtoms"] = json!("350000000000000000");
                p["minimumDestinationAtoms"] = q["minimumDestinationAtoms"].clone();
                (
                    "nep141:unit-fixture.near",
                    "0x3333333333333333333333333333333333333333".to_string(),
                    "USDT",
                    18,
                )
            } else {
                (asset, token, symbol, 6)
            };
            let mut row: Value =
                parse(include_str!("../../ios/Tests/Fixtures/vault-cycle-v3.json")).unwrap();
            let id = format!(
                "eip155:{chain}:{}",
                row["descriptor"]["address"].as_str().unwrap()
            );
            row["descriptor"]["vaultId"] = json!(id);
            row["descriptor"]["chainId"] = json!(chain);
            row["descriptor"]["asset"] = json!({"assetId":asset,"address":token.to_lowercase(),"decimals":decimals,"symbol":symbol});
            row["descriptor"]
                .as_object_mut()
                .unwrap()
                .remove("descriptorHash");
            let hash = format!("{:#x}", keccak256(row["descriptor"].to_string()));
            row["descriptor"]["descriptorHash"] = json!(hash);
            row["vaultRef"]["descriptorHash"] = json!(hash);
            row["vaultRef"]["vaultId"] = json!(id);
            row["executionPolicy"]["chainId"] = json!(chain);
            row["chainId"] = json!(chain);
            row["cycleIndex"] = json!(7);
            row["intentId"] = json!(format!("earn-v3:fixture-generation:{id}:7"));
            row["distribution"] = p["distribution"].clone();
            p["version"] = json!(3);
            p["profileChainId"] = json!(chain);
            p["expectedRecipient"] = json!(recipient);
            let verified = json!({"descriptor":row["descriptor"],"policy":row["executionPolicy"],"bodyHash":row["registryBodyHash"]});
            let mut runtime = row["executionPolicy"].clone();
            runtime["maximumProviderFeeBps"] = json!(4);
            runtime["payoutAsset"] = row["descriptor"]["asset"].clone();
            runtime["payoutAsset"]["chainId"] = json!(chain);
            runtime["payoutAsset"]["feeRoute"] = json!(format!("fixture{chain}"));
            let is_gas = chain == 43114 && alternate;
            if is_gas {
                let gas = json!({"kind":"native","delivery":"direct-native","chainId":chain,"address":"0x0000000000000000000000000000000000000000","assetId":"nep141:test-gas.near","symbol":"AVAX","decimals":18,"feeRoute":"gasReserve43114"});
                row["gasReserve"] = json!({"gasAsset":gas,"slotGasInputUsdcAtoms":"370001"});
                runtime["gasAsset"] = gas;
                p["suballocation"] = json!({"purpose":"gas-reserve","slotGasInputUsdcAtoms":"370001","distributionBudgetAtoms":row["distributionBudgetAtoms"]});
                j["suballocation"] = p["suballocation"].clone();
                q["operationId"] = json!("private_source_1_0_gas");
            }
            let terms = json!({"version":3,"walletGeneration":row["walletGeneration"],"intentId":row["intentId"],"vaultRef":row["vaultRef"],"journeyId":row["depositJourneyId"],"maximumProviderFeeBps":4,"proposal":p});
            crate::earn_vault::validate_saved_earn_vault(row.to_string())
                .unwrap_or_else(|_| panic!("invalid saved row {chain}"));
            let mut switched = runtime.clone();
            switched["payoutAsset"]["address"] =
                json!("0x9999999999999999999999999999999999999999");
            assert!(
                VaultPayoutContext::from_verified(
                    row.clone(),
                    &verified,
                    &switched.to_string(),
                    &terms.to_string()
                )
                .is_err()
            );
            let (ctx, proposal) = VaultPayoutContext::from_verified(
                row.clone(),
                &verified,
                &runtime.to_string(),
                &terms.to_string(),
            )
            .unwrap_or_else(|_| panic!("invalid terms for {chain}"));
            let (asset, token) = if is_gas {
                (
                    "nep141:test-gas.near",
                    "0x0000000000000000000000000000000000000000".to_owned(),
                )
            } else {
                (asset, token)
            };
            q["version"] = json!(3);
            q["profileChainId"] = json!(chain);
            q["destinationChainId"] = json!(chain);
            q["destinationToken"] = json!(token);
            q["destinationAssetId"] = json!(asset);
            q["destinationRecipient"] = json!(recipient);
            for request in ["quoteRequest", "quoteResponse"] {
                let req = if request == "quoteRequest" {
                    &mut q[request]
                } else {
                    &mut q[request]["quoteRequest"]
                };
                req["recipient"] = json!(recipient);
                req["destinationAsset"] = json!(asset);
            }
            q["vaultBinding"] = row["vaultRef"].clone();
            q["allocation"] = json!({"cycleIndex":7,"journeyId":row["depositJourneyId"],"leg":p["leg"],"distribution":p["distribution"]});
            if is_gas {
                q["allocation"]["suballocation"] = p["suballocation"].clone();
            }
            q["providerFeeBps"] = json!(0);
            q["feePolicy"] = json!({"version":"fixture","route":ctx.route,"totalBps":0,"appFees":[],"referral":null,"integratorFeeBps":0,"applicationFeeAtoms":"0"});
            j["walletGeneration"] = row["walletGeneration"].clone();
            j["intentId"] = row["intentId"].clone();
            j["vaultRef"] = row["vaultRef"].clone();
            j["journeyId"] = row["depositJourneyId"].clone();
            j["cycleIndex"] = json!(7);
            j["investmentSlot"] = json!(0);
            j["operationId"] = p["operationId"].clone();
            j["revision"] = json!(1);
            let op =
                PrivateEarnPayoutOperation::construct(proposal, vec![0; 32], Some(ctx)).unwrap();
            let mut other = j.clone();
            other["walletGeneration"] = json!("other");
            assert!(
                op.prepare(q.to_string(), b.to_string(), other.to_string())
                    .is_err()
            );
            op.prepare(q.to_string(), b.to_string(), j.to_string())
                .unwrap();
            op.approve(op.review_hash().unwrap()).unwrap();
            if chain == 1 {
                assert!(op.sign(other.to_string()).is_err());
                assert!(op.sign(j.to_string()).is_err());
            } else {
                assert!(op.sign(j.to_string()).is_ok());
            }
        }
    }
    #[test]
    fn private_v3_rejects_unverified_manifest_and_legacy_entry_rejects_v3() {
        let (mut p, _, _, _) = fixture("swap", 0, 0);
        p["version"] = json!(3);
        assert!(PrivateEarnPayoutOperation::new(p.to_string(), vec![0; 32]).is_err());
        assert!(
            PrivateEarnPayoutOperation::new_v3(
                "{}".into(),
                "{}".into(),
                "{}".into(),
                p.to_string(),
                vec![0; 32]
            )
            .is_err()
        );
    }
    #[test]
    fn version_two_ethereum_private_balance_signs_the_saved_distribution_once() {
        let (p, q, b, j) = ethereum_fixture();
        let op = operation(&p);
        let review = op
            .prepare(q.to_string(), b.to_string(), j.to_string())
            .unwrap();
        assert!(review.contains("Target Ethereum chain 1"));
        assert!(review.contains("USDC 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"));
        assert!(review.contains("3700 bps"));
        assert!(review.contains("370001 atoms"));
        op.approve(op.review_hash().unwrap()).unwrap();
        let signed: Value = parse(&op.sign(j.to_string()).unwrap()).unwrap();
        assert_eq!(signed["payload"], q["intent"]["payload"]);
        assert!(op.sign(j.to_string()).is_err());
    }
    #[test]
    fn ethereum_legacy_hold_and_invest_keep_the_saved_ten_ninety_roles() {
        for (leg, slot, debit) in [("hold", 0, 100000u64), ("invest", 1, 900001u64)] {
            let (mut p, mut q, b, mut j) = ethereum_fixture();
            p.as_object_mut().unwrap().remove("distribution");
            p["leg"] = json!(leg);
            p["amountAtoms"] = json!(debit.to_string());
            p["minimumDestinationAtoms"] = json!((debit - 20000).to_string());
            let recipient =
                crate::derive_earn_cycle_addresses(vec![0; 32], 1, 7).unwrap()[slot].clone();
            p["expectedRecipient"] = json!(recipient);
            q["operationId"] = json!(format!("private_source_1_{slot}"));
            q["destinationRecipient"] = json!(recipient);
            q["amountAtoms"] = json!(debit.to_string());
            q["minimumDestinationAtoms"] = json!((debit - 20000).to_string());
            for field in ["quoteRequest", "quoteResponse"] {
                let request = if field == "quoteRequest" {
                    &mut q[field]
                } else {
                    &mut q[field]["quoteRequest"]
                };
                request["recipient"] = json!(recipient);
                request["amount"] = json!(debit.to_string());
            }
            q["quoteResponse"]["quote"]["amountIn"] = json!(debit.to_string());
            q["quoteResponse"]["quote"]["amountOut"] = json!((debit - 10000).to_string());
            q["quoteResponse"]["quote"]["minAmountOut"] = json!((debit - 20000).to_string());
            let mut payload: Value = parse(q["intent"]["payload"].as_str().unwrap()).unwrap();
            payload["intents"][0]["tokens"] =
                json!({format!("imt:{}:{SOURCE_ASSET}","ab".repeat(32)):debit.to_string()});
            q["intent"]["payload"] = json!(payload.to_string());
            j["reservedAtoms"] = json!(debit.to_string());
            j["payloadHash"] = json!(format!("{:#x}", keccak256(payload.to_string().as_bytes())));
            let operation = operation(&p);
            let review = operation
                .prepare(q.to_string(), b.to_string(), j.to_string())
                .unwrap();
            assert!(review.contains("hold=floor10%, invest=remainder90%"));
            operation.approve(operation.review_hash().unwrap()).unwrap();
            assert!(operation.sign(j.to_string()).is_ok());
        }
    }
    #[test]
    fn ethereum_qualified_fees_cannot_use_robinhood_or_withdrawal_authority() {
        let (p, mut q, b, j) = ethereum_fixture();
        let fees = json!([{"recipient":"widget_collect.sputnik-dao.near","fee":4}]);
        q["providerFeeBps"] = json!(4);
        q["feePolicy"] = json!({"version":"operator-qualified-ethereum-fixture","route":"payoutEthereum","totalBps":4,"appFees":fees,"referral":null,"integratorFeeBps":0,"applicationFeeAtoms":"0"});
        q["quoteResponse"]["quoteRequest"]["appFees"] = fees;
        let review = operation(&p)
            .prepare(q.to_string(), b.to_string(), j.to_string())
            .unwrap();
        assert!(review.contains("total 4 bps"));
        for route in ["payoutRobinhood", "withdrawal"] {
            q["feePolicy"]["route"] = json!(route);
            assert!(
                operation(&p)
                    .prepare(q.to_string(), b.to_string(), j.to_string())
                    .is_err()
            );
        }
    }
    #[test]
    fn legacy_private_proposal_rejects_explicit_null_version() {
        let (mut p, _, _, _) = fixture("swap", 0, 0);
        p["version"] = Value::Null;
        assert!(PrivateEarnPayoutOperation::new(p.to_string(), vec![0; 32]).is_err());
    }
    #[test]
    fn ethereum_private_balance_rejects_legacy_and_changed_authority() {
        let (p, q, b, j) = ethereum_fixture();
        for mutation in 0..5 {
            let mut changed = p.clone();
            match mutation {
                0 => {
                    changed.as_object_mut().unwrap().remove("version");
                }
                1 => changed["version"] = json!(1),
                2 => changed["profileChainId"] = json!(143),
                3 => changed["expectedRecipient"] = p["expectedSigner"].clone(),
                _ => changed["amountAtoms"] = json!("370002"),
            }
            assert!(PrivateEarnPayoutOperation::new(changed.to_string(), vec![0; 32]).is_err());
        }
        for mutation in 0..8 {
            let mut changed = q.clone();
            match mutation {
                0 => changed["destinationChainId"] = json!(4663),
                1 => changed["destinationToken"] = json!(DESTINATION_TOKEN),
                2 => changed["destinationAssetId"] = json!(DESTINATION_ASSET),
                3 => changed["destinationRecipient"] = p["expectedSigner"].clone(),
                4 => changed["amountAtoms"] = json!("370002"),
                5 => changed["minimumDestinationAtoms"] = json!("349999"),
                6 => {
                    changed.as_object_mut().unwrap().remove("version");
                }
                _ => changed["profileChainId"] = json!(4663),
            }
            assert!(
                operation(&p)
                    .prepare(changed.to_string(), b.to_string(), j.to_string())
                    .is_err(),
                "mutation {mutation}"
            );
        }
    }
    #[test]
    fn qualified_provider_fees_are_bound_to_the_exact_quote_and_review() {
        let (p, mut prepared, balance, journal) = fixture("swap", 0, 0);
        let fees = json!([
            {"recipient":"widget_collect.sputnik-dao.near","fee":25},
            {"recipient":"service.near","fee":20}
        ]);
        prepared["providerFeeBps"] = json!(45);
        prepared["feePolicy"] = json!({"version":"qualified","route":"payoutRobinhood","totalBps":45,"appFees":fees,"referral":"aurora-qualified","integratorFeeBps":0,"applicationFeeAtoms":"0"});
        prepared["quoteResponse"]["quoteRequest"]["appFees"] = fees;
        prepared["quoteResponse"]["quoteRequest"]["referral"] = json!("aurora-qualified");
        let review = operation(&p)
            .prepare(
                prepared.to_string(),
                balance.to_string(),
                journal.to_string(),
            )
            .unwrap();
        assert!(review.contains("total 45 bps"));
        assert!(review.contains("Gizu/integrator fee 0"));
        for mutation in 0..8 {
            let mut changed = prepared.clone();
            match mutation {
                0 => {
                    changed.as_object_mut().unwrap().remove("feePolicy");
                }
                1 => changed["providerFeeBps"] = json!(44),
                2 => changed["feePolicy"]["route"] = json!("withdrawal"),
                3 => changed["feePolicy"]["integratorFeeBps"] = json!(1),
                4 => changed["quoteResponse"]["quoteRequest"]["appFees"][0]["fee"] = json!(24),
                5 => changed["quoteResponse"]["quoteRequest"]["referral"] = json!("other"),
                6 => {
                    changed["quoteResponse"]["quote"]["appFees"] =
                        json!([{"recipient":"extra","fee":1}])
                }
                _ => changed["quoteResponse"]["quote"]["applicationFeeAtoms"] = json!("1"),
            }
            assert!(
                operation(&p)
                    .prepare(
                        changed.to_string(),
                        balance.to_string(),
                        journal.to_string()
                    )
                    .is_err(),
                "mutation {mutation}"
            );
        }
    }
    #[test]
    fn existing_swap_and_earn_funds_sign_the_exact_investment_payload_once() {
        for (kind, chain, cycle) in [("swap", 0, 0), ("earn", 1, 0), ("earn", 4663, 3)] {
            let (p, prepared, balance, journal) = fixture(kind, chain, cycle);
            let op = operation(&p);
            assert!(op.sign(journal.to_string()).is_err());
            let review = op
                .prepare(
                    prepared.to_string(),
                    balance.to_string(),
                    journal.to_string(),
                )
                .unwrap();
            assert!(review.contains("INVEST EXISTING PRIVATE FUNDS"));
            assert!(review.contains("3700 bps"));
            assert!(review.contains("cycle 7"));
            assert!(!review.contains("WITHDRAW"));
            assert!(op.approve("another review".into()).is_err());
            let hash = op.review_hash().unwrap();
            op.approve(hash.clone()).unwrap();
            assert!(op.approve(hash).is_err());
            assert!(
                op.prepare(
                    prepared.to_string(),
                    balance.to_string(),
                    journal.to_string()
                )
                .is_err()
            );
            assert!(op.sign(format!("{journal} ")).is_err());
            let signed: Value = parse(&op.sign(journal.to_string()).unwrap()).unwrap();
            assert_eq!(signed["payload"], prepared["intent"]["payload"]);
            assert_eq!(signed["standard"], "erc191");
            let signature = bs58::decode(
                signed["signature"]
                    .as_str()
                    .unwrap()
                    .strip_prefix("secp256k1:")
                    .unwrap(),
            )
            .into_vec()
            .unwrap();
            let recovered = k256::ecdsa::VerifyingKey::recover_from_prehash(
                crate::swap::evm::personal_hash(signed["payload"].as_str().unwrap().as_bytes())
                    .as_slice(),
                &k256::ecdsa::Signature::from_slice(&signature[..64]).unwrap(),
                k256::ecdsa::RecoveryId::from_byte(signature[64]).unwrap(),
            )
            .unwrap();
            assert_eq!(address(&recovered), p["source"]["address"]);
            assert!(op.sign(journal.to_string()).is_err());
            assert!(op.review_hash().is_err());
        }
    }
    #[test]
    fn proposal_derivation_distribution_and_budget_mutations_fail_closed() {
        let (p, _, _, _) = fixture("swap", 0, 0);
        for mutation in 0..20 {
            let mut p = p.clone();
            match mutation {
                0 => p["kind"] = json!("confidentialPayout"),
                1 => p["revision"] = json!(0),
                2 => p["profileChainId"] = json!(1),
                3 => p["cycleIndex"] = json!(8),
                4 => p["source"]["cycleIndex"] = json!(1),
                5 => p["source"]["profileChainId"] = json!(4663),
                6 => p["source"]["kind"] = json!("other"),
                7 => p["source"]["address"] = p["expectedRecipient"].clone(),
                8 => p["expectedSigner"] = p["expectedRecipient"].clone(),
                9 => p["expectedRecipient"] = p["expectedSigner"].clone(),
                10 => p["source"]["amountAtoms"] = json!("1000000"),
                11 => p["amountAtoms"] = json!("370000"),
                12 => p["splitOffsetAtoms"] = json!("0"),
                13 => p["distribution"]["weightsBps"] = json!([5000, 5000]),
                14 => p["distribution"]["weightsBps"] = json!([3700, 6200]),
                15 => p["leg"] = json!("invest:1"),
                16 => p["deadlineMs"] = json!(clock().unwrap() + 120000),
                17 => p["minimumDestinationAtoms"] = json!("0"),
                18 => p["minimumDestinationAtoms"] = json!("370002"),
                _ => p["quoteId"] = json!("unrecognized"),
            }
            assert!(
                PrivateEarnPayoutOperation::new(p.to_string(), vec![0; 32]).is_err(),
                "mutation {mutation}"
            );
        }
        for (chain, cycle) in [(0, 0), (143, 0), (4663, u32::MAX)] {
            let mut bad = p.clone();
            bad["source"]["kind"] = json!("earn");
            bad["source"]["profileChainId"] = json!(chain);
            bad["source"]["cycleIndex"] = json!(cycle);
            assert!(PrivateEarnPayoutOperation::new(bad.to_string(), vec![0; 32]).is_err());
        }
    }
    #[test]
    fn authenticated_balance_quote_and_journal_mutations_cannot_reach_review() {
        let (p, prepared, balance, journal) = fixture("earn", 4663, 2);
        for mutation in 0..32 {
            let op = operation(&p);
            let (mut q, mut b, mut j) = (prepared.clone(), balance.clone(), journal.clone());
            match mutation {
                0 => b["timestampMs"] = json!(clock().unwrap() - 60001),
                1 => b["authenticated"] = json!(false),
                2 => b["operationScoped"] = json!(true),
                3 => b["assetId"] = json!(DESTINATION_ASSET),
                4 => b["available"] = json!("370000"),
                5 => b["confidentialAddress"] = p["expectedRecipient"].clone(),
                6 => q["operationId"] = json!("private_source_1_1"),
                7 => q["destinationRecipient"] = p["expectedSigner"].clone(),
                8 => q["destinationToken"] = json!("0x754704Bc059F8C67012fEd69BC8A327a5aafb603"),
                9 => q["destinationChainId"] = json!(1),
                10 => q["destinationAssetId"] = json!(SOURCE_ASSET),
                11 => q["assetId"] = json!(DESTINATION_ASSET),
                12 => q["amountAtoms"] = json!("370002"),
                13 => q["observedAtMs"] = json!(clock().unwrap() - 60001),
                14 => q["expiresAtMs"] = json!(clock().unwrap() + 120000),
                15 => q["quoteRequest"]["refundTo"] = p["expectedRecipient"].clone(),
                16 => q["quoteResponse"]["quoteRequest"]["amount"] = json!("370002"),
                17 => q["quoteResponse"]["quote"]["minAmountOut"] = json!("370002"),
                18 => {
                    q["quoteResponse"]["quote"]["minAmountOut"] = json!("349999");
                    q["minimumDestinationAtoms"] = json!("349999");
                }
                19 => {
                    q["quoteResponse"]["quoteRequest"]["appFees"] =
                        json!([{"recipient":"fee","fee":1}])
                }
                20 => q["quoteResponse"]["quote"]["integratorFeeBps"] = json!(1),
                21 => q["intent"]["standard"] = json!("other"),
                22 => j["nonce"] = json!(STANDARD.encode([8; 32])),
                23 => j["payloadHash"] = json!(format!("0x{}", "c".repeat(64))),
                24 => j["reservedAtoms"] = json!("370000"),
                25 => j["reservationId"] = json!(format!("0x{}", "g".repeat(64))),
                26 => j["unresolved"] = json!(true),
                27 => q["quoteResponse"]["quoteRequest"]["slippageTolerance"] = json!(1000),
                _ => {
                    let mut message: Value =
                        parse(q["intent"]["payload"].as_str().unwrap()).unwrap();
                    match mutation {
                        28 => message["signer_id"] = p["expectedRecipient"].clone(),
                        29 => message["nonce"] = json!(STANDARD.encode([0; 32])),
                        30 => message["intents"][0]["receiver_id"] = json!("foreign"),
                        _ => {
                            message["intents"][0]["tokens"] = json!({format!("imt:{}:{DESTINATION_ASSET}", "ab".repeat(32)):"370001"})
                        }
                    }
                    let payload = message.to_string();
                    j["payloadHash"] = json!(format!("{:#x}", keccak256(payload.as_bytes())));
                    q["intent"]["payload"] = json!(payload);
                }
            }
            assert!(
                op.prepare(q.to_string(), b.to_string(), j.to_string())
                    .is_err(),
                "mutation {mutation}"
            );
            assert!(op.review_hash().is_err());
            assert!(op.sign(j.to_string()).is_err());
        }
    }
    #[test]
    fn duplicate_tokens_expiry_invalidation_and_concurrent_signing_are_bounded() {
        let (p, mut q, b, mut j) = fixture("swap", 0, 0);
        let payload = q["intent"]["payload"]
            .as_str()
            .unwrap()
            .replace("\"370001\"}", "\"370001\",\"extra\":\"1\"}");
        q["intent"]["payload"] = json!(payload);
        j["payloadHash"] = json!(format!("{:#x}", keccak256(payload.as_bytes())));
        assert!(
            operation(&p)
                .prepare(q.to_string(), b.to_string(), j.to_string())
                .is_err()
        );
        let (p, q, b, j) = fixture("swap", 0, 0);
        let op = operation(&p);
        op.prepare(q.to_string(), b.to_string(), j.to_string())
            .unwrap();
        op.approve(op.review_hash().unwrap()).unwrap();
        let handles = (0..2)
            .map(|_| {
                let op = op.clone();
                let j = j.to_string();
                std::thread::spawn(move || op.sign(j))
            })
            .collect::<Vec<_>>();
        assert_eq!(
            handles
                .into_iter()
                .map(|h| u8::from(h.join().unwrap().is_ok()))
                .sum::<u8>(),
            1
        );
        let op = operation(&p);
        op.invalidate();
        assert!(
            op.prepare(q.to_string(), b.to_string(), j.to_string())
                .is_err()
        );
        let op = operation(&p);
        op.state.lock().unwrap().lifetime = Duration::ZERO;
        assert!(op.review_hash().is_err());
    }
}
