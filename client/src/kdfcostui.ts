// "Measure encryption password cost" (issue018): runs the timing on open, shows the median and copies a report.
import { App, Modal, Notice, Platform, Setting } from "obsidian";
import { copyText } from "./clipboard";
import { KDF_COST_RUNS, kdfCostReport, measureKdfCost } from "./e2ee/kdfcost";

/** The `ios:` / `android:` source prefix the perf protocol asks for, or the desktop OS. */
export function osLabel(): string {
  if (Platform.isIosApp) return "ios";
  if (Platform.isAndroidApp) return "android";
  if (Platform.isMacOS) return "macos";
  if (Platform.isWin) return "windows";
  return "linux";
}

export class KdfCostModal extends Modal {
  private closed = false;
  constructor(app: App, private measure: typeof measureKdfCost = measureKdfCost) { super(app); }

  onOpen(): void { this.closed = false; this.titleEl.setText("Encryption password cost"); void this.run(); }
  onClose(): void { this.closed = true; this.contentEl.empty(); }

  private async run(): Promise<void> {
    const c = this.contentEl; c.empty();
    const status = c.createEl("p", { text: `Measuring: run 1 of ${KDF_COST_RUNS}…` });
    try {
      const r = await this.measure((done) => { if (done < KDF_COST_RUNS) status.setText(`Measuring: run ${done + 1} of ${KDF_COST_RUNS}…`); });
      if (this.closed) return;
      const report = kdfCostReport(r, osLabel());
      status.setText(`Unlocking an encrypted vault takes about ${r.median.toFixed(2)} seconds on this device.`);
      c.createEl("pre", { text: report }).setAttribute("style", "white-space:pre-wrap;user-select:text;font-size:12px;");
      new Setting(c)
        .addButton((b) => b.setButtonText("Copy").setCta().onClick(async () => {
          new Notice((await copyText(report)) ? "SelfSync: measurement copied" : "SelfSync: copy failed. Select the text manually.");
        }))
        .addButton((b) => b.setButtonText("Close").onClick(() => this.close()));
    } catch (e) {
      if (!this.closed) status.setText(`The measurement failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
