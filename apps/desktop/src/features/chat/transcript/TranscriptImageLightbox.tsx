import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import {
  IconClose,
  IconDownload,
  IconExternal,
  IconMinus,
  IconPlus,
} from "../../../components/icons";
import { Button, TooltipButton } from "../../../components/ui";
import { useBlockingOverlay } from "../../../lib/blocking-overlay";
import { portalToBody } from "../../../lib/portal-visibility";
import {
  computeFitZoom,
  isSafeLightboxDownloadSrc,
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  stepLightboxZoom,
} from "./transcript-image-lightbox";
import "../../../styles/transcript-image-lightbox.css";

export type TranscriptLightboxImage = {
  src: string;
  alt?: string;
  title?: string;
  onOpenExternal?: () => void;
  externalLabel?: string;
};

export type OpenTranscriptImageLightbox = (
  image: TranscriptLightboxImage,
) => void;

export function lightboxImageTrigger(label: string): HTMLAttributes<HTMLImageElement> {
  return {
    role: "button",
    tabIndex: 0,
    "aria-label": label,
    onClickCapture: (event) => event.currentTarget.focus(),
    onKeyDown: (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.click();
    },
  };
}

const TranscriptImageLightboxContext =
  createContext<OpenTranscriptImageLightbox | null>(null);

export function useTranscriptImageLightbox(): OpenTranscriptImageLightbox | null {
  return useContext(TranscriptImageLightboxContext);
}

export function TranscriptImageLightboxProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [image, setImage] = useState<TranscriptLightboxImage | null>(null);
  const focusReturnRef = useRef<HTMLElement | null>(null);

  const open = useCallback<OpenTranscriptImageLightbox>((next) => {
    if (
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement
    ) {
      focusReturnRef.current = document.activeElement;
    } else {
      focusReturnRef.current = null;
    }
    setImage(next);
  }, []);

  const close = useCallback(() => setImage(null), []);

  return (
    <TranscriptImageLightboxContext.Provider value={open}>
      {children}
      {image ? (
        <TranscriptImageLightboxDialog
          image={image}
          onClose={close}
          focusReturnRef={focusReturnRef}
        />
      ) : null}
    </TranscriptImageLightboxContext.Provider>
  );
}

export function TranscriptImageLightboxDialog({
  image,
  onClose,
  focusReturnRef,
}: {
  image: TranscriptLightboxImage;
  onClose: () => void;
  focusReturnRef: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [natural, setNatural] = useState<{
    src: string;
    width: number;
    height: number;
  } | null>(null);
  const [manualZoom, setManualZoom] = useState<{
    src: string;
    value: number;
  } | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  useBlockingOverlay();

  const src = image.src;
  const failed = failedSrc === src;
  const size = !failed && natural?.src === src ? natural : null;
  const fit = computeFitZoom(size, viewport);
  const zoom = manualZoom?.src === src ? manualZoom.value : fit;
  const title =
    image.title?.trim() || image.alt?.trim() || t("chat.imagePreview.title");
  const isRemote = /^https?:/i.test(src);
  const canDownload = !failed && isSafeLightboxDownloadSrc(src);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      focusReturnRef.current?.focus();
    };
  }, [focusReturnRef]);

  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const resize = () =>
      setViewport({
        width: element.clientWidth,
        height: element.clientHeight,
      });
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = imgRef.current;
    if (!element || !element.complete || element.naturalWidth <= 0) return;
    setNatural({
      src,
      width: element.naturalWidth,
      height: element.naturalHeight,
    });
  }, [src]);

  const zoomBy = (direction: "in" | "out") => {
    setManualZoom({ src, value: stepLightboxZoom(zoom, direction) });
  };

  const dismissBackdrop = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.target === event.currentTarget) {
      onClose();
    }
  };

  const externalLabel = image.externalLabel ?? t("chat.previewFile");

  return portalToBody(
    <dialog
      ref={dialogRef}
      className="transcript-image-lightbox"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={dismissBackdrop}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "+" || event.key === "=") {
          event.preventDefault();
          if (size) zoomBy("in");
        } else if (event.key === "-") {
          event.preventDefault();
          if (size) zoomBy("out");
        } else if (event.key === "0") {
          event.preventDefault();
          setManualZoom(null);
        }
      }}
    >
      <header className="transcript-image-lightbox-header">
        <TooltipButton
          type="button"
          autoFocus
          onClick={onClose}
          tooltip={t("common.close")}
          ariaLabel={t("common.close")}
        >
          <IconClose size={18} />
        </TooltipButton>
        <strong className="transcript-image-lightbox-title">{title}</strong>
        <div className="transcript-image-lightbox-actions">
          {image.onOpenExternal ? (
            <TooltipButton
              type="button"
              onClick={() => {
                onClose();
                image.onOpenExternal?.();
              }}
              tooltip={externalLabel}
              ariaLabel={externalLabel}
            >
              <IconExternal size={18} />
            </TooltipButton>
          ) : null}
          {canDownload ? (
            <a
              href={src}
              download={image.title || image.alt || "image"}
              aria-label={t("chat.imagePreview.download")}
              title={t("chat.imagePreview.download")}
            >
              <IconDownload size={18} />
            </a>
          ) : null}
        </div>
      </header>
      <div
        className="transcript-image-lightbox-viewport"
        ref={viewportRef}
        onClick={dismissBackdrop}
      >
        {!failed ? (
          <img
            ref={imgRef}
            src={src}
            alt={image.alt ?? title}
            draggable={false}
            referrerPolicy={isRemote ? "no-referrer" : undefined}
            data-sized={size ? "true" : undefined}
            style={
              size
                ? { width: size.width * zoom, height: size.height * zoom }
                : undefined
            }
            onLoad={(event) => {
              const { naturalWidth: width, naturalHeight: height } =
                event.currentTarget;
              if (width > 0 && height > 0) {
                setNatural({ src, width, height });
              }
            }}
            onError={() => setFailedSrc(src)}
          />
        ) : (
          <p role="status">{t("settings.imagePreviewUnavailable")}</p>
        )}
      </div>
      <footer className="transcript-image-lightbox-footer">
        <div className="transcript-image-lightbox-zoom">
          <TooltipButton
            type="button"
            disabled={!size || zoom <= LIGHTBOX_MIN_ZOOM}
            onClick={() => zoomBy("out")}
            tooltip={t("menu.zoomOut")}
            ariaLabel={t("menu.zoomOut")}
          >
            <IconMinus size={18} />
          </TooltipButton>
          <output>{Math.round(zoom * 100)}%</output>
          <TooltipButton
            type="button"
            disabled={!size || zoom >= LIGHTBOX_MAX_ZOOM}
            onClick={() => zoomBy("in")}
            tooltip={t("menu.zoomIn")}
            ariaLabel={t("menu.zoomIn")}
          >
            <IconPlus size={18} />
          </TooltipButton>
          <Button
            type="button"
            variant="ghost"
            disabled={!size}
            onClick={() => setManualZoom(null)}
          >
            {t("chat.imagePreview.fit")}
          </Button>
        </div>
      </footer>
    </dialog>,
  );
}
