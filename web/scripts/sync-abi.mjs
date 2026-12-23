import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const outDir = process.env.FOUNDRY_OUT_DIR
  ? path.resolve(process.env.FOUNDRY_OUT_DIR)
  : path.join(repoRoot, "out");
const abiOutDir = path.resolve(__dirname, "../src/abi");
const checkOnly = process.argv.includes("--check");

const TARGETS = [
  { artifact: "OpenBetCore.sol/OpenBetCore.json", exportName: "OpenBetCoreABI", outFile: "OpenBetCore.ts" },
  { artifact: "OpenBetPool.sol/OpenBetPool.json", exportName: "OpenBetPoolABI", outFile: "OpenBetPool.ts" },
  { artifact: "OpenBetOrder.sol/OpenBetOrder.json", exportName: "OpenBetOrderABI", outFile: "OpenBetOrder.ts" },
  { artifact: "OpenBetNativeRouter.sol/OpenBetNativeRouter.json", exportName: "OpenBetNativeRouterABI", outFile: "OpenBetNativeRouter.ts" },
  { artifact: "SocialMultisigResolver.sol/SocialMultisigResolver.json", exportName: "SocialMultisigResolverABI", outFile: "SocialMultisigResolver.ts" },
  { artifact: "ChainlinkPriceResolver.sol/ChainlinkPriceResolver.json", exportName: "ChainlinkPriceResolverABI", outFile: "ChainlinkPriceResolver.ts" },
  { artifact: "OptimisticBondResolver.sol/OptimisticBondResolver.json", exportName: "OptimisticBondResolverABI", outFile: "OptimisticBondResolver.ts" },
  { artifact: "AggregatorV3Interface.sol/AggregatorV3Interface.json", exportName: "AggregatorV3InterfaceABI", outFile: "AggregatorV3Interface.ts" },
  { artifact: "IERC20Metadata.sol/IERC20Metadata.json", exportName: "IERC20MetadataABI", outFile: "IERC20Metadata.ts" },
  { artifact: "IERC20PermitMinimal.sol/IERC20PermitMinimal.json", exportName: "IERC20PermitMinimalABI", outFile: "IERC20PermitMinimal.ts" },
  { artifact: "draft-IERC6093.sol/IERC20Errors.json", exportName: "IERC20ErrorsABI", outFile: "IERC20Errors.ts" },
  { artifact: "IERC1271.sol/IERC1271.json", exportName: "IERC1271ABI", outFile: "IERC1271.ts" },
];

fs.mkdirSync(abiOutDir, { recursive: true });

const indexLines = [];
for (const target of TARGETS) {
  const artifactPath = path.join(outDir, target.artifact);
  if (!fs.existsSync(artifactPath)) {
    throw new Error(`Missing Foundry artifact: ${artifactPath}. Run 'forge build' first.`);
  }
  const parsed = JSON.parse(fs.readFileSync(artifactPath, "utf8"));
  const rendered =
    `// Auto-generated from Foundry artifact ${target.artifact} via scripts/sync-abi.mjs. Do not edit manually.\n` +
    `export const ${target.exportName} = ${JSON.stringify(parsed.abi, null, 2)} as const;\n`;
  const destPath = path.join(abiOutDir, target.outFile);
  if (checkOnly) {
    if (!fs.existsSync(destPath)) {
      throw new Error(`Missing committed ABI file: ${destPath}`);
    }
    const existing = fs.readFileSync(destPath, "utf8");
    if (existing !== rendered) {
      throw new Error(`ABI drift detected in ${destPath}. Run 'npm run sync-abi' after 'forge build'.`);
    }
  } else {
    fs.writeFileSync(destPath, rendered, "utf8");
  }
  indexLines.push(`export { ${target.exportName} } from "./${target.outFile.replace(/\.ts$/, "")}";`);
}

const indexContent = indexLines.join("\n") + "\n";
const indexDest = path.join(abiOutDir, "index.ts");
if (checkOnly) {
  if (!fs.existsSync(indexDest) || fs.readFileSync(indexDest, "utf8") !== indexContent) {
    throw new Error(`ABI index drift detected in ${indexDest}.`);
  }
  console.log(`ABI parity check passed across all ${TARGETS.length} contract/interface artifacts.`);
} else {
  fs.writeFileSync(indexDest, indexContent, "utf8");
  console.log(`Synced ${TARGETS.length} ABIs into ${abiOutDir}`);
}
