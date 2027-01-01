import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { allowInsecureUserEndpoints } from "@loom/shared";
import { api } from "../../lib/api";
import { IconChevronLeft, IconChevronRight, IconX } from "../icons";
import { Input, TooltipButton, cx } from "../ui";

export const MARKET_PAGE_SIZE = 24;

/** Observe `networkPolicy` so market source pickers match host plaintext rules. */
export function useAllowInsecureMarketSources(onAllowed: () => void): boolean {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void api
      .getSettings()
      .then((settings) => {
        if (cancelled) return;
        const insecure = allowInsecureUserEndpoints(settings);
        setAllowed(insecure);
        if (insecure) onAllowed();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  return allowed;
}

export function MarketPanelHeader({
  prefix,
  backLabel,
  title,
  subtitle,
  sourcesLabel,
  search,
  searchPlaceholder,
  onBack,
  onOpenSources,
  onSearchChange,
}: {
  prefix: "sklm" | "mcpm";
  backLabel: string;
  title: string;
  subtitle: string;
  sourcesLabel: string;
  search: string;
  searchPlaceholder: string;
  onBack: () => void;
  onOpenSources: () => void;
  onSearchChange: (value: string) => void;
}) {
  return (
    <div className={`${prefix}-head`}>
      <div className={`${prefix}-head-copy`}>
        <button type="button" className={`${prefix}-back`} onClick={onBack}>
          <IconChevronLeft size={14} />
          {backLabel}
        </button>
        <h3 className={`${prefix}-title`}>{title}</h3>
        <p className={`${prefix}-subtitle`}>{subtitle}</p>
      </div>
      <div className={`${prefix}-head-actions`}>
        <button type="button" className={`${prefix}-back`} onClick={onOpenSources}>
          {sourcesLabel}
        </button>
      </div>
      <div className={`${prefix}-search`}>
        <Input
          className={`${prefix}-search-input`}
          value={search}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          onChange={(event) => onSearchChange(event.target.value)}
        />
      </div>
    </div>
  );
}

export function MarketCategoryTabs<T extends string>({
  prefix,
  ariaLabel,
  categories,
  selected,
  labelFor,
  onSelect,
}: {
  prefix: "sklm" | "mcpm";
  ariaLabel: string;
  categories: readonly T[];
  selected: "all" | T;
  labelFor: (id: "all" | T) => string;
  onSelect: (id: "all" | T) => void;
}) {
  return (
    <div className={`${prefix}-cats`} role="tablist" aria-label={ariaLabel}>
      {(["all", ...categories] as const).map((id) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={selected === id}
          className={cx(`${prefix}-chip`, selected === id && "is-active")}
          onClick={() => onSelect(id)}
        >
          {labelFor(id)}
        </button>
      ))}
    </div>
  );
}

export function MarketPager({
  prefix,
  currentPage,
  totalPages,
  totalItems,
  prevLabel,
  nextLabel,
  pageInfo,
  jumpLabel,
  onPageChange,
}: {
  prefix: "sklm" | "mcpm";
  currentPage: number;
  totalPages: number;
  totalItems: number;
  prevLabel: string;
  nextLabel: string;
  pageInfo: string;
  jumpLabel: string;
  onPageChange: (page: number) => void;
}) {
  const [jump, setJump] = useState("");
  if (totalPages <= 1 || totalItems === 0) return null;

  const wanted = new Set<number>([1, 2, totalPages, totalPages - 1]);
  for (let p = currentPage - 2; p <= currentPage + 2; p += 1) {
    if (p >= 1 && p <= totalPages) wanted.add(p);
  }
  const ordered = [...wanted].sort((a, b) => a - b);
  const items: Array<number | "…"> = [];
  let previous = 0;
  for (const p of ordered) {
    if (p - previous > 1) items.push("…");
    items.push(p);
    previous = p;
  }

  const doJump = () => {
    const target = Number.parseInt(jump, 10);
    setJump("");
    if (!Number.isNaN(target)) {
      onPageChange(Math.min(totalPages, Math.max(1, target)));
    }
  };

  return (
    <div className={`${prefix}-pager`}>
      <button
        type="button"
        className={`${prefix}-page-btn`}
        disabled={currentPage <= 1}
        aria-label={prevLabel}
        onClick={() => onPageChange(currentPage - 1)}
      >
        <IconChevronLeft size={14} />
      </button>
      {items.map((item, index) =>
        item === "…" ? (
          <span key={`gap-${index}`} className={`${prefix}-page-ellipsis`}>
            …
          </span>
        ) : (
          <button
            key={item}
            type="button"
            className={cx(`${prefix}-page-btn`, item === currentPage && "is-active")}
            onClick={() => onPageChange(item)}
          >
            {item}
          </button>
        ),
      )}
      <span className={`${prefix}-page-info`}>{pageInfo}</span>
      <input
        className={`${prefix}-page-jump field-input`}
        type="text"
        inputMode="numeric"
        value={jump}
        placeholder={String(currentPage)}
        aria-label={jumpLabel}
        onChange={(event) => setJump(event.target.value.replace(/\D/g, ""))}
        onKeyDown={(event) => {
          if (event.key === "Enter") doJump();
        }}
      />
      <button
        type="button"
        className={`${prefix}-page-btn`}
        disabled={currentPage >= totalPages}
        aria-label={nextLabel}
        onClick={() => onPageChange(currentPage + 1)}
      >
        <IconChevronRight size={14} />
      </button>
    </div>
  );
}

/** Portaled modal sheet shared by Skill & MCP market install and source dialogs. */
export function MarketSheet({
  prefix,
  titleId,
  header,
  note,
  actions,
  canDismiss = true,
  onClose,
  children,
}: {
  prefix: "sklm" | "mcpm";
  titleId: string;
  header: ReactNode;
  note: string;
  actions: ReactNode;
  canDismiss?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return createPortal(
    <div
      className={`overlay ext-sheet-overlay ${prefix}-overlay`}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && canDismiss) onClose();
      }}
    >
      <div
        className={`dialog ext-sheet ${prefix}-sheet`}
        role="dialog"
        aria-modal
        aria-labelledby={titleId}
      >
        <div className="ext-sheet-head">
          {header}
          <TooltipButton
            type="button"
            className="ext-sheet-close"
            ariaLabel={t("common.close")}
            tooltip={t("common.close")}
            onClick={onClose}
          >
            <IconX size={14} />
          </TooltipButton>
        </div>
        <div className="ext-sheet-body">{children}</div>
        <div className="ext-sheet-actions">
          <span className="ext-sheet-note">{note}</span>
          <div className="ext-sheet-actions-end">{actions}</div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
