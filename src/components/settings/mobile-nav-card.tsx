'use client';

import { ControlGroup } from '@/components/ui/page-header';

import { useCallback, useMemo, useState } from 'react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { MdCheck, MdMoreHoriz } from 'react-icons/md';
import { useAppContext } from '@/components/layout/app-layout';
import { useToast } from '@/components/providers/toast-provider';
import { navItems } from '@/components/layout/nav-config';
import { useJiggleReorder, JiggleModeBar } from '@/components/ui/jiggle-reorder';
import {
    MAX_BOTTOM_NAV_TABS,
    resolveBottomNavIds,
    toggleBottomNavId,
} from '@/lib/bottom-nav-prefs';
import type { NavigationPage } from '@/types';

/**
 * Settings → General card for customizing the mobile bottom-nav tabs: pick up to
 * `MAX_BOTTOM_NAV_TABS` pages and drag them into order. "More" is rendered as a
 * greyed, non-reorderable trailing cell because it is always the last tab.
 *
 * Two distinct surfaces on purpose: the preview row carries the jiggle-reorder
 * hook (whose `onClickCapture` swallows clicks inside `[data-jiggle-item]` while
 * jiggling, so it can't host selection), and the chip grid below does the
 * selecting. AppLayout keeps pending changes across tabs.
 */
export function MobileNavCard() {
    const appContext = useAppContext();
    const toast = useToast();

    const heading = `text-lg font-semibold mb-1 text-foreground`;
    const subtext = `text-sm text-muted-foreground`;
    const idleCls = 'text-muted-foreground';

    const storedIds = appContext?.bottomNavIds ?? null;
    const displayMode = appContext?.displayMode;
    // Uncustomized users see (and can immediately drag) the resolved defaults;
    // the first mutation persists the full explicit list.
    const chosen = useMemo(() => resolveBottomNavIds(storedIds, displayMode), [storedIds, displayMode]);
    const isCustomized = Boolean(storedIds);

    const setBottomNavIds = appContext?.setBottomNavIds;
    const saving = appContext?.savingBottomNav ?? false;
    const persist = useCallback(
        async (next: string[] | null) => {
            if (!setBottomNavIds || saving) return;
            const result = await setBottomNavIds(next);
            if (!result.success) toast.error('Could not save navigation', result.error);
            else toast.success(next === null ? 'Default tabs restored' : 'Mobile tabs saved');
        },
        [setBottomNavIds, saving, toast],
    );

    const [jiggling, setJiggling] = useState(false);
    const reorder = useJiggleReorder({
        ids: chosen,
        axis: 'x',
        jiggling,
        onJiggleChange: setJiggling,
        onReorder: (nextIds) => persist(nextIds),
        disabled: saving || chosen.length < 2,
    });
    const { ref: previewRef, ...previewRest } = reorder.containerProps;

    const toggle = (id: NavigationPage) => {
        const next = toggleBottomNavId(chosen, id);
        if (next) persist(next); // null ⇒ at the min/max bound: silent no-op
    };

    return (
        <Card>
            <h2 className={heading}>Mobile navigation</h2>
            <p className={subtext}>
                Choose up to {MAX_BOTTOM_NAV_TABS} tabs for the bottom bar on your phone, and drag to
                reorder. &quot;More&quot; is always the last tab.
            </p>

            {chosen.length >= 2 && (
                <button
                    type="button"
                    disabled={saving}
                    onClick={() => setJiggling(true)}
                    className="sr-only focus:not-sr-only focus:mb-2 focus:inline-flex focus:items-center focus:min-h-[44px] focus:px-3 focus:rounded-lg focus:border focus:surface-border"
                >
                    Reorder tabs
                </button>
            )}

            {/* Preview of the real bar — reorder surface only (selection lives in
                the chip grid below). */}
            <div
                ref={previewRef as React.Ref<HTMLDivElement>}
                {...previewRest}
                className="material-control-group mt-4 overflow-hidden flex items-stretch h-16"
            >
                {chosen.map((id) => {
                    const item = navItems.find((n) => n.id === id);
                    if (!item) return null;
                    const { ref: itemRef, ...itemRest } = reorder.getItemProps(id);
                    return (
                        <div
                            key={id}
                            ref={itemRef as React.Ref<HTMLDivElement>}
                            {...itemRest}
                            className={`flex flex-col items-center justify-center gap-0.5 flex-1 min-w-0 text-[0.7rem] font-medium ${idleCls}`}
                        >
                            <span data-jiggle-inner="" className="flex flex-col items-center gap-0.5">
                                {item.icon}
                                <span className="truncate max-w-full px-0.5">{item.label}</span>
                            </span>
                        </div>
                    );
                })}
                {/* Never registered with the jiggle hook — "More" is fixed. */}
                <div
                    title="Always the last tab"
                    className={`flex flex-col items-center justify-center gap-0.5 flex-1 min-w-0 text-[0.7rem] font-medium text-muted-foreground ${idleCls}`}
                >
                    <MdMoreHoriz size={20} />
                    <span>More</span>
                </div>
            </div>
            <p className={`mt-2 ${subtext}`}>Press and hold a tab to reorder</p>

            <ControlGroup className="mt-4" aria-label="Choose mobile navigation">
                {navItems.map((item) => {
                    const selected = chosen.includes(item.id);
                    const disabled = (!selected && chosen.length >= MAX_BOTTOM_NAV_TABS) || (selected && chosen.length === 1);
                    return (
                        <button
                            key={item.id}
                            type="button"
                            aria-pressed={selected}
                            disabled={saving || disabled}
                            onClick={() => toggle(item.id)}
                            className={`inline-flex items-center gap-2 rounded-full border-2 px-3 min-h-[44px] text-sm font-medium transition-colors ${
                                selected
                                    ? 'border-accent-500 bg-accent-50 dark:bg-accent-400/15'
                                    : 'border-border hover:border-input'
                            } ${disabled ? 'opacity-40 cursor-not-allowed' : ''}`}
                        >
                            {item.icon}
                            <span>{item.label}</span>
                            {selected && <MdCheck size={16} className="opacity-70" />}
                        </button>
                    );
                })}
            </ControlGroup>

            <p className={`mt-3 ${subtext}`} aria-live="polite">
                {chosen.length} of {MAX_BOTTOM_NAV_TABS} tabs selected — at least 1 tab plus More.
            </p>

            {isCustomized && (
                <div className="mt-2 flex flex-wrap items-center gap-3">
                    <Button label="Reset to default" disabled={saving} text severity="secondary" onClick={() => persist(null)} />
                    <span className={subtext}>Applies in both Simple and Advanced modes.</span>
                </div>
            )}

            <JiggleModeBar
                jiggling={jiggling}
                onDone={() => setJiggling(false)}
                hint="Drag to reorder tabs"
            />
        </Card>
    );
}
