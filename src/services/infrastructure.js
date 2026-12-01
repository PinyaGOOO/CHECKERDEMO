import { ProxmoxSshAdapter } from "../adapters/proxmox-ssh.js";
import { EcoRouterSerialAdapter } from "../adapters/ecorouter-serial.js";
import { applyEcoRouterHostnameChecks, applyHostnameChecks, recalculateDeviceScores } from "../checks/hostnames.js";
import { applyTopologyNetworkChecks } from "../checks/basic-network.js";
import { applyInternetAccessChecks } from "../checks/internet-access.js";
import { applyEcoRouterRoutingChecks } from "../checks/ecorouter-routing.js";
import { applyDhcpAndTimezoneChecks } from "../checks/dhcp-timezone.js";
import { applyUserChecks } from "../checks/users.js";
import { applySshChecks } from "../checks/ssh.js";
import { applyDnsChecks } from "../checks/dns.js";
import { applyOfficialAssessment } from "../checks/official-assessment.js";

const adapter = new ProxmoxSshAdapter({
  alias: process.env.CHECKER_SSH_ALIAS || "checker",
  transport: process.env.CHECKER_TRANSPORT === "local" ? "local" : "ssh"
});
const ecoRouterSerial = new EcoRouterSerialAdapter();
let cache = null;
let cachedAt = 0;
const cacheTtl = 5_000;

export async function getInfrastructure({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cachedAt < cacheTtl) return cache;
  cache = await adapter.inventory();
  cachedAt = Date.now();
  return cache;
}

export async function applyLiveInfrastructure(assessment, { report = () => {} } = {}) {
  try {
    report({ kind: "command", command: "pvesh get /cluster/resources --type vm", message: "Получаем состояние виртуальных машин" });
    const infrastructure = await getInfrastructure();
    const byVmid = new Map(infrastructure.vms.map((vm) => [vm.vmid, vm]));
    for (const device of assessment.devices) {
      const vm = byVmid.get(device.vmid);
      device.state = vm?.status ?? "unknown";
      device.live = vm ?? null;
      for (const check of device.checks) {
        check.status = "unknown";
        check.score = 0;
        check.source = "pending";
        check.evidence = "Проверка для этого критерия ещё не подключена";
        check.duration = null;
      }
      device.score = 0;
      device.assessedMaxScore = 0;
      device.checkMode = "pending";
    }
    assessment.lab.mode = "live";
    assessment.lab.connection = {
      ok: true,
      source: infrastructure.source,
      alias: infrastructure.alias,
      node: infrastructure.node,
      fetchedAt: infrastructure.fetchedAt
    };
    await applyHostnameChecks(assessment, adapter, report);
    if (adapter.transport === "local") {
      // One running-config snapshot per EcoRouter is shared by every static
      // configuration check during this assessment run.
      ecoRouterSerial.beginSnapshot();
      await applyEcoRouterHostnameChecks(assessment, adapter, ecoRouterSerial, report);
      await applyTopologyNetworkChecks(assessment, adapter, ecoRouterSerial, report);
      await applyInternetAccessChecks(assessment, adapter, ecoRouterSerial, report);
      await applyEcoRouterRoutingChecks(assessment, adapter, ecoRouterSerial, report);
      await applyDhcpAndTimezoneChecks(assessment, adapter, ecoRouterSerial, report);
      await applyUserChecks(assessment, adapter, ecoRouterSerial, report);
      await applySshChecks(assessment, adapter, report);
      await applyDnsChecks(assessment, adapter, ecoRouterSerial, report);
    }
    for (const device of assessment.devices) device.checks = device.checks.filter((check) => check.source !== "pending");
    recalculateDeviceScores(assessment);
    applyOfficialAssessment(assessment);
  } catch (error) {
    // The sample snapshot is a template, never evidence for a real assessment.
    // Let the run fail without replacing the last completed result.
    throw new Error(`Проверка не завершена: ${error.message}`, { cause: error });
  }
  return assessment;
}

export function resetInfrastructureCache() {
  cache = null;
  cachedAt = 0;
}
