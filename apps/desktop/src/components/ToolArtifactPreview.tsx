import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { TOOL_ARTIFACT_CHUNK_MAX_BYTES, type ToolArtifactMetadata } from "@pi-desktop/shared";
import { api } from "../lib/api";
import { LargeTextPreview } from "./LargeTextPreview";
import { Button } from "./ui";

export function ToolArtifactPreview({ artifact, preview }: {
  artifact: ToolArtifactMetadata | null;
  preview: string;
}) {
  const { t } = useTranslation();
  const [chunk, setChunk] = useState<{ text: string; start: number; end: number; eof: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(true);
  const decoder = useRef(new TextDecoder());
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function load() {
    if (!artifact || pending.current || chunk?.eof) return;
    pending.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const result = await api.readToolArtifact({
        sessionId: artifact.sessionId,
        artifactId: artifact.id,
        offset: chunk?.end ?? 0,
        length: TOOL_ARTIFACT_CHUNK_MAX_BYTES,
      });
      if (!mounted.current) return;
      if (result.artifact.size !== artifact.size ||
        result.artifact.sha256 !== artifact.sha256 ||
        result.artifact.mediaType !== artifact.mediaType) {
        throw new Error("Artifact metadata changed");
      }
      const bytes = Uint8Array.from(atob(result.dataBase64), (char) => char.charCodeAt(0));
      const textual = /^(text\/|application\/(?:json|xml)(?:;|$))|[+]json(?:;|$)|[+]xml(?:;|$)/i.test(artifact.mediaType);
      setChunk({
        text: textual ? decoder.current.decode(bytes, { stream: !result.eof }) : result.dataBase64,
        start: result.offset,
        end: result.offset + bytes.length,
        eof: result.eof,
      });
    } catch {
      if (mounted.current) setFailed(true);
    } finally {
      pending.current = false;
      if (mounted.current) setLoading(false);
    }
  }

  return (
    <div className="tool-artifact-preview" data-testid="tool-artifact-preview"
      data-artifact-id={artifact?.id} data-session-id={artifact?.sessionId}>
      <LargeTextPreview text={preview} preClassName="tool-row-content" />
      {!artifact ? (
        <div className="tool-note is-error" role="alert" data-testid="tool-artifact-error">{t("chat.toolArtifactInvalid")}</div>
      ) : (
        <>
          <dl className="tool-fields">
            <div className="tool-field"><dt className="tool-field-label">{t("chat.toolArtifactType")}</dt><dd className="tool-field-value">{artifact.mediaType}</dd></div>
            <div className="tool-field"><dt className="tool-field-label">{t("chat.toolArtifactSize")}</dt><dd className="tool-field-value">{t("chat.toolArtifactBytes", { size: artifact.size })}</dd></div>
            <div className="tool-field"><dt className="tool-field-label">{t("chat.toolArtifactDigest")}</dt><dd className="tool-field-value">{artifact.sha256}</dd></div>
          </dl>
          {chunk && (
            <>
              <div role="status" data-testid="tool-artifact-range">{t("chat.toolArtifactRange", { start: chunk.start, end: chunk.end, size: artifact.size })}</div>
              <div data-testid="tool-artifact-chunk">
                <LargeTextPreview
                  key={chunk.start}
                  text={chunk.text}
                  preClassName="tool-row-content"
                />
              </div>
            </>
          )}
          {failed && <div className="tool-note is-error" role="alert" data-testid="tool-artifact-error">{t("chat.toolArtifactReadFailed")}</div>}
          <Button type="button" variant="ghost" size="sm" data-testid="tool-artifact-read" disabled={loading || chunk?.eof}
            onClick={() => void load()}>
            {t(loading ? "chat.toolArtifactLoading" : chunk?.eof ? "chat.toolArtifactEnd" :
              chunk ? "chat.toolArtifactNext" : "chat.toolArtifactRead")}
          </Button>
          <div className="tool-block-more">{t("chat.toolArtifactBounded")}</div>
        </>
      )}
    </div>
  );
}
