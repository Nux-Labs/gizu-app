import { formatMon } from "@/domain/wallet/amounts";
test("formats integer wei exactly", () => {
  expect(formatMon("0")).toBe("0");
  expect(formatMon("1")).toBe("0.000000000000000001");
  expect(formatMon("123456789123456789123456789")).toBe("123456789.123456789123456789");
  expect(() => formatMon("1e18")).toThrow();
});
