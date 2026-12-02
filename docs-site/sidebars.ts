import type { SidebarsConfig } from "@docusaurus/plugin-content-docs";

const section = (label: string, items: string[]) => ({
  type: "category" as const,
  label,
  collapsible: false,
  items,
});

const sidebars: SidebarsConfig = {
  docs: [
    section("Get started", ["intro", "getting-started", "how-it-works"]),
    section("Using Gizu", [
      "passkey-wallet",
      "adding-funds",
      "investing",
      "portfolio",
      "withdrawing",
    ]),
    section("Privacy", ["privacy"]),
    section("Technical", [
      "architecture",
      "transaction-flows",
      "security",
      "supported-networks",
    ]),
    section("Reference", ["faq"]),
  ],
};

export default sidebars;
