import { deriveCampaignKey, readAttributionFromFilename } from "./filename-attribution";

export interface InstallAttribution {
  /** For `reportStart({ campaign })`. */
  campaign: string | null;
  /** Everything that was in the tag. It came with a download, so do not trust it. */
  tags: Record<string, string>;
  source: "filename" | "executable" | "env";
}

/**
 * Reads the campaign tag that Thoon puts in a downloaded file's name. An installer has to read its own
 * name, because the installed app no longer has it. An installer or script can pass the campaign on in
 * the `THOON_CAMPAIGN` environment variable.
 */
export function readInstallAttribution(input: {
  filename?: string;
  executablePath?: string;
  env?: Readonly<Record<string, string | undefined>>;
}): InstallAttribution | null {
  const names = [
    ["filename", input.filename],
    ["executable", input.executablePath],
  ] as const;
  for (const [source, name] of names) {
    const tags = name ? readAttributionFromFilename(name) : null;
    if (tags) return { campaign: deriveCampaignKey(tags) ?? null, tags, source };
  }
  const campaign = deriveCampaignKey({ campaign: input.env?.THOON_CAMPAIGN ?? "" });
  return campaign ? { campaign, tags: { campaign }, source: "env" } : null;
}
