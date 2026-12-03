import XCTest
@testable import GizuStoredSignerNative

private final class SourcePreparationRPC: StoredTransferRPC {
  let owner = "0x" + String(repeating:"11",count:20)
  let recipient = "0x" + String(repeating:"22",count:20)
  var clock: UInt64 = 1000
  var height: UInt64 = 100
  var transactionNonce: UInt64 = 4
  var operationNonce = "7"
  var senderCode = "0x"
  var recipientCode = "0x"
  var changedCode: String?
  var balance = "1000000"
  var baseFee = "0x64"

  func call(_ method: String, _ params: [Any]) async throws -> Any {
    guard method == "eth_getBlockByNumber" else { throw WalletFailure.invalid }
    return ["number":"0x"+String(height,radix:16),"timestamp":"0x"+String(clock,radix:16),
      "hash":"0x"+String(repeating:height == 100 ? "aa" : "cc",count:32),
      "parentHash":"0x"+String(repeating:"bb",count:32),"baseFeePerGas":baseFee]
  }

  func text(_ method: String, _ params: [Any]) async throws -> String {
    switch method {
    case "eth_chainId": return "0x8f"
    case "eth_getTransactionCount": return "0x"+String(transactionNonce,radix:16)
    case "eth_getCode":
      let address = params[0] as? String
      if address == owner { return senderCode }
      if address == recipient { return recipientCode }
      return address == changedCode ? "0x6001" : "0x6000"
    case "eth_call":
      let query = try EarnValues.object(params[0]), data = try rpcText(query,"data")
      let value: String
      if query["to"] as? String == EarnSourceRPC.entryPoint { value = operationNonce }
      else if data.hasPrefix("0x70a08231") { value = balance }
      else if data.hasPrefix("0xdd62ed3e") { value = "10000" }
      else if data == "0x313ce567" { value = "6" }
      else { throw WalletFailure.invalid }
      return try "0x"+earnAmountWord(value:value)
    default: throw WalletFailure.invalid
    }
  }
}

final class EarnSourcePreparationTests: XCTestCase {
  func testProviderDelayRefreshesObservationWithoutFreezingFeesOrFunds() async throws {
    let rpc = SourcePreparationRPC()
    let source = EarnSourceRPC(chain:143,rpc:rpc,now:{ rpc.clock })
    let initial = try await source.state(owner:rpc.owner,recipient:rpc.recipient)
    rpc.clock = 1016; rpc.height = 101; rpc.baseFee = "0x65"; rpc.balance = "0"
    let fresh = try await source.preparationState(initial:initial,owner:rpc.owner,recipient:rpc.recipient)
    XCTAssertEqual(initial.observedAt,1000)
    XCTAssertEqual(fresh.observedAt,1016)
    XCTAssertEqual(fresh.blockNumber,101)
    XCTAssertEqual(fresh.baseFeeWei,"101")
    XCTAssertEqual(fresh.tokenBalanceAtoms,"0")
  }

  func testRefreshRejectsNonceOrAuthorityChanges() async throws {
    for change in ["transaction-nonce","operation-nonce","sender-code","recipient-code","token-code","paymaster-code","implementation-code","entrypoint-code"] {
      let rpc = SourcePreparationRPC()
      let reader = EarnSourceRPC(chain:143,rpc:rpc,now:{ rpc.clock })
      let initial = try await reader.state(owner:rpc.owner,recipient:rpc.recipient)
      rpc.clock = 1016; rpc.height = 101
      switch change {
      case "transaction-nonce": rpc.transactionNonce = 5
      case "operation-nonce": rpc.operationNonce = "8"
      case "sender-code": rpc.senderCode = "0xef0100"+EarnSourceRPC.implementation.dropFirst(2)
      case "recipient-code": rpc.recipientCode = "0x6000"
      case "token-code": rpc.changedCode = try fundingUsdc(143)
      case "paymaster-code": rpc.changedCode = EarnSourceRPC.paymaster
      case "implementation-code": rpc.changedCode = EarnSourceRPC.implementation
      default: rpc.changedCode = EarnSourceRPC.entryPoint
      }
      do {
        _ = try await reader.preparationState(initial:initial,owner:rpc.owner,recipient:rpc.recipient)
        XCTFail("Accepted changed \(change)")
      } catch WalletFailure.invalid {}
    }
  }
}
