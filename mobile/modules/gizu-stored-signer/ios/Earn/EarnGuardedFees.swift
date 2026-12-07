import Foundation

/// Fee planning stays inside the native, user-approved aggregate ceiling.
internal enum EarnGuardedFees {
  static func reviewedBudget(gasUnits: String, rate: String) throws -> String {
    try earnAmountProduct(left: gasUnits, right: bufferedRate(rate))
  }

  static func transactionRate(suggested: String, minimumRate: String, gasUnits: String, remainingBudget: String) throws -> String {
    guard let units = UInt64(try FundingAtoms.validate(gasUnits)), units > 0 else { throw WalletFailure.invalid }
    let affordable = try divide(remainingBudget, by: units).quotient
    try require(try EarnValues.atLeast(affordable, minimumRate))
    let rate = try EarnValues.atLeast(suggested, minimumRate) ? suggested : minimumRate
    let buffered = try bufferedRate(rate)
    // The reviewed budget already includes headroom. A later fee increase may use it,
    // but cannot add another margin beyond the remaining approved maximum.
    return FundingAtoms.less(affordable, buffered) ? affordable : buffered
  }

  private static func bufferedRate(_ rate: String) throws -> String {
    let (whole, remainder) = try divide(rate, by: 20)
    let margin = try FundingAtoms.add(whole, remainder == 0 ? "0" : "1")
    return try FundingAtoms.add(rate, margin)
  }

  /// Exact integer division for U256 amounts, including gas-unit divisors near UInt64.max.
  private static func divide(_ amount: String, by divisor: UInt64) throws -> (quotient: String, remainder: UInt64) {
    let validated = try FundingAtoms.validate(amount)
    var remainder: UInt64 = 0
    var digits = [UInt8]()
    for digit in validated.utf8 {
      let product = remainder.multipliedFullWidth(by: 10)
      let (low, carry) = product.low.addingReportingOverflow(UInt64(digit - 48))
      let part = divisor.dividingFullWidth((high: product.high + (carry ? 1 : 0), low: low))
      digits.append(UInt8(part.quotient) + 48)
      remainder = part.remainder
    }
    let quotient = String(bytes: digits.drop(while: { $0 == 48 }), encoding: .utf8)!
    return (quotient.isEmpty ? "0" : quotient, remainder)
  }
}
