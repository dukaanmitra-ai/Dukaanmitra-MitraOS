import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  LayoutDashboard,
  RefreshCw,
  MessageSquare,
  Brain,
  Plus,
  Search,
  ShieldCheck,
  X,
  AlertCircle,
  Loader2,
} from 'lucide-react';
import {
  OperationalLoopItem,
  LoopRunItem,
  LoopRoleScope,
  LoopDomain,
  DEFAULT_DEMO_LOOPS,
  fetchOperationalLoops,
  createOperationalLoop,
  triggerOperationalLoop,
  pauseOperationalLoop,
  resumeOperationalLoop,
} from '../services/loopsApi';

const DOMAIN_FILTERS: Array<{ id: string; label: string; scope?: LoopRoleScope }> = [
  { id: 'all', label: 'All' },
  { id: 'finance', label: 'Finance', scope: 'finance' },
  { id: 'client', label: 'Merchant', scope: 'client' },
  { id: 'sales_rep', label: 'Growth', scope: 'sales_rep' },
  { id: 'delivery_lead', label: 'Delivery', scope: 'delivery_lead' },
];

const LOOP_TEMPLATES: Array<{
  label: string;
  name: string;
  roleScope: LoopRoleScope;
  domain: LoopDomain;
  cronExpression: string;
  scheduleLabel: string;
  webhookUrl: string;
  guardrailPolicy: string;
}> = [
  {
    label: 'Finance: Hinglish Khata Daily Recon',
    name: 'Hinglish Khata Daily Recon',
    roleScope: 'finance',
    domain: 'finance',
    cronExpression: '0 21 * * *',
    scheduleLabel: 'Daily 21:00 IST',
    webhookUrl: 'https://hooks.n8n.dukaanops.in/khata-recon',
    guardrailPolicy: 'Draft-only, no direct consumer mutations',
  },
  {
    label: 'Merchant: Low-Stock Reorder Draft',
    name: 'Low-Stock Reorder Draft',
    roleScope: 'client',
    domain: 'merchant',
    cronExpression: '0 */6 * * *',
    scheduleLabel: 'Every 6 hours',
    webhookUrl: 'https://hooks.n8n.dukaanops.in/reorder-draft',
    guardrailPolicy: 'Draft-only, requires merchant PO sign-off',
  },
  {
    label: 'Growth: Udhaar Overdue Approval',
    name: 'Udhaar Overdue Approval',
    roleScope: 'sales_rep',
    domain: 'growth',
    cronExpression: '0 10 * * 1,4',
    scheduleLabel: 'Mon & Thu 10:00',
    webhookUrl: 'https://hooks.n8n.dukaanops.in/udhaar-approval',
    guardrailPolicy: 'Human-in-the-loop required before WhatsApp send',
  },
  {
    label: 'Delivery: Dispatch Manifest Sync',
    name: 'Delivery Dispatch Sync',
    roleScope: 'delivery_lead',
    domain: 'delivery',
    cronExpression: '*/30 * * * *',
    scheduleLabel: 'Every 30 mins',
    webhookUrl: 'https://hooks.n8n.dukaanops.in/dispatch-sync',
    guardrailPolicy: 'Read-only manifest sync, no route overrides',
  },
];

function formatRunOutcome(run: LoopRunItem): string {
  const sec = typeof run.durationMs === 'number' ? `${(run.durationMs / 1000).toFixed(1)}s` : '0.0s';
  if (run.status === 'COMPLETED') return `Completed · ${sec}`;
  if (run.status === 'BLOCKED_BY_GUARDRAIL') return `Blocked by guardrail · ${sec}`;
  if (run.status === 'FAILED') return `Failed · ${sec}`;
  if (run.status === 'CANCELLED') return `Cancelled · ${sec}`;
  return `${run.status} · ${sec}`;
}

function formatRunTime(run: LoopRunItem): string {
  if (run.displayTime) return run.displayTime;
  const date = new Date(run.createdAt);
  if (Number.isNaN(date.getTime())) return 'Just now';
  return date.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatWebhookHost(loop: OperationalLoopItem): string {
  if (!loop.webhookTarget) return 'Not configured';
  if (loop.webhookTarget.url) {
    try {
      const parsed = new URL(loop.webhookTarget.url);
      return `${parsed.host}${parsed.pathname}`;
    } catch {
      return loop.webhookTarget.host;
    }
  }
  return loop.webhookTarget.host;
}

export const OperationalLoopsConsole: React.FC = () => {
  const [loops, setLoops] = useState<OperationalLoopItem[]>(DEFAULT_DEMO_LOOPS);
  const [selectedId, setSelectedId] = useState<string>(DEFAULT_DEMO_LOOPS[0].id);
  const [activeFilter, setActiveFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [busyLoopId, setBusyLoopId] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ type: 'info' | 'error'; text: string } | null>(null);

  // Create loop modal state
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [formName, setFormName] = useState(LOOP_TEMPLATES[0].name);
  const [formRoleScope, setFormRoleScope] = useState<LoopRoleScope>(LOOP_TEMPLATES[0].roleScope);
  const [formDomain, setFormDomain] = useState<LoopDomain>(LOOP_TEMPLATES[0].domain);
  const [formCron, setFormCron] = useState(LOOP_TEMPLATES[0].cronExpression);
  const [formScheduleLabel, setFormScheduleLabel] = useState(LOOP_TEMPLATES[0].scheduleLabel);
  const [formWebhookUrl, setFormWebhookUrl] = useState(LOOP_TEMPLATES[0].webhookUrl);
  const [formGuardrail, setFormGuardrail] = useState(LOOP_TEMPLATES[0].guardrailPolicy);
  const [formError, setFormError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);

  useEffect(() => {
    let mounted = true;
    fetchOperationalLoops().then(({ loops: fetched }) => {
      if (mounted && fetched.length > 0) {
        setLoops(fetched);
        setSelectedId((prev) => (fetched.some((l) => l.id === prev) ? prev : fetched[0].id));
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const filteredLoops = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return loops.filter((loop) => {
      const matchesScope = activeFilter === 'all' || loop.roleScope === activeFilter;
      const matchesQuery =
        !q ||
        loop.name.toLowerCase().includes(q) ||
        loop.roleScope.toLowerCase().includes(q) ||
        loop.scheduleLabel.toLowerCase().includes(q) ||
        loop.status.toLowerCase().includes(q) ||
        (loop.runs || []).some((r) => r.status.toLowerCase().includes(q));
      return matchesScope && matchesQuery;
    });
  }, [loops, activeFilter, searchQuery]);

  const selectedLoop = useMemo(() => {
    return (
      loops.find((l) => l.id === selectedId) ||
      filteredLoops[0] ||
      loops[0] ||
      null
    );
  }, [loops, filteredLoops, selectedId]);

  const handleTogglePause = async (loop: OperationalLoopItem) => {
    setBusyLoopId(loop.id);
    setNotice(null);
    try {
      if (loop.status === 'ACTIVE') {
        const res = await pauseOperationalLoop(loop.id, 'Paused from BazaarSync Studio');
        setLoops((prev) =>
          prev.map((item) =>
            item.id === loop.id
              ? res.loop || { ...item, status: 'PAUSED', pausedAt: new Date().toISOString() }
              : item,
          ),
        );
        setNotice({ type: 'info', text: `Paused "${loop.name}" and cancelled repeatable schedule.` });
      } else {
        const res = await resumeOperationalLoop(loop.id);
        setLoops((prev) =>
          prev.map((item) =>
            item.id === loop.id
              ? res.loop || { ...item, status: 'ACTIVE', pausedAt: null }
              : item,
          ),
        );
        setNotice({ type: 'info', text: `Resumed "${loop.name}" and re-registered schedule.` });
      }
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Action denied by RBAC policy.',
      });
    } finally {
      setBusyLoopId(null);
    }
  };

  const handleRunNow = async (loop: OperationalLoopItem) => {
    setBusyLoopId(loop.id);
    setNotice(null);
    try {
      const { run } = await triggerOperationalLoop(loop.id, {
        payload: { triggeredFrom: 'bazaarsync-studio' },
      });
      setLoops((prev) =>
        prev.map((item) =>
          item.id === loop.id
            ? { ...item, lastRunAt: run.createdAt, runs: [run, ...(item.runs || [])].slice(0, 10) }
            : item,
        ),
      );
      setSelectedId(loop.id);
      setNotice({
        type: run.status === 'BLOCKED_BY_GUARDRAIL' || run.status === 'FAILED' ? 'error' : 'info',
        text:
          run.status === 'BLOCKED_BY_GUARDRAIL'
            ? run.guardrailReason || 'Execution blocked by guardrail.'
            : `Dispatched signed n8n run (${run.idempotencyKey.slice(0, 12)}…) for "${loop.name}".`,
      });
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to trigger loop.',
      });
    } finally {
      setBusyLoopId(null);
    }
  };

  const handleApplyTemplate = (idx: number) => {
    const tpl = LOOP_TEMPLATES[idx];
    if (!tpl) return;
    setFormName(tpl.name);
    setFormRoleScope(tpl.roleScope);
    setFormDomain(tpl.domain);
    setFormCron(tpl.cronExpression);
    setFormScheduleLabel(tpl.scheduleLabel);
    setFormWebhookUrl(tpl.webhookUrl);
    setFormGuardrail(tpl.guardrailPolicy);
    setFormError(null);
  };

  const handleCreateLoop = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!formWebhookUrl.trim().startsWith('https://')) {
      setFormError('Outbound n8n webhook URL must use HTTPS and match the workspace allowlist.');
      return;
    }
    setIsCreating(true);
    try {
      const { loop } = await createOperationalLoop({
        name: formName.trim(),
        roleScope: formRoleScope,
        domain: formDomain,
        cronExpression: formCron.trim(),
        scheduleLabel: formScheduleLabel.trim() || formCron.trim(),
        webhookUrl: formWebhookUrl.trim(),
        guardrailPolicy: formGuardrail.trim(),
        requiresApproval: true,
      });
      setLoops((prev) => [loop, ...prev]);
      setSelectedId(loop.id);
      setIsCreateOpen(false);
      setNotice({ type: 'info', text: `Created and scheduled "${loop.name}".` });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not create operational loop.');
    } finally {
      setIsCreating(false);
    }
  };

  return (
    <div
      className="min-h-screen flex bg-[#f8f9ff] text-[#0b1c30] antialiased"
      style={{ fontFamily: "'Inter', 'Poppins', ui-sans-serif, system-ui, sans-serif" }}
    >
      {/* Slim Left Navigation Sidebar */}
      <aside className="fixed left-0 top-0 h-full w-60 bg-white border-r border-[#c7c4d8] flex flex-col justify-between px-3 py-4 z-20">
        <div>
          {/* Brand Header */}
          <div className="flex items-center gap-2.5 px-2.5 pb-5 mb-3 border-b border-[#c7c4d8]/60">
            <div className="w-8 h-8 rounded-lg bg-[#4f46e5] flex items-center justify-center text-white shrink-0">
              <RefreshCw size={17} />
            </div>
            <div className="min-w-0">
              <div className="text-[14px] font-semibold leading-5 text-[#0b1c30] truncate">
                BazaarSync Studio
              </div>
              <div className="text-[12px] font-medium leading-4 text-[#464555] truncate">
                DukaanMitra OS
              </div>
            </div>
          </div>

          {/* Navigation Links */}
          <nav aria-label="Main Navigation" className="space-y-1">
            <Link
              to="/admin"
              className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] font-medium text-[#464555] hover:bg-[#eff4ff] hover:text-[#0b1c30] transition-colors"
            >
              <LayoutDashboard size={17} />
              <span>Platform Dashboard</span>
            </Link>
            <Link
              to="/loops"
              aria-current="page"
              className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] font-semibold bg-[#e2dfff]/60 text-[#3525cd] transition-colors"
            >
              <RefreshCw size={17} />
              <span>Operational Loops</span>
            </Link>
            <Link
              to="/whatsapp"
              className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] font-medium text-[#464555] hover:bg-[#eff4ff] hover:text-[#0b1c30] transition-colors"
            >
              <MessageSquare size={17} />
              <span>WhatsApp Munim</span>
            </Link>
            <Link
              to="/knowledge"
              className="flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-[13px] font-medium text-[#464555] hover:bg-[#eff4ff] hover:text-[#0b1c30] transition-colors"
            >
              <Brain size={17} />
              <span>AI Knowledge</span>
            </Link>
          </nav>
        </div>

        {/* Bottom Operator Profile */}
        <div className="pt-3 border-t border-[#c7c4d8]/60 px-2 flex items-center gap-2.5">
          <div className="w-7 h-7 rounded-full bg-[#e5eeff] flex items-center justify-center text-[#3525cd] text-[12px] font-semibold shrink-0">
            DM
          </div>
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[#0b1c30] truncate">Ops Console</div>
            <div className="text-[12px] font-medium text-[#464555] truncate">
              v2.4 · Production
            </div>
          </div>
        </div>
      </aside>

      {/* Main Workspace */}
      <main className="ml-60 flex-1 min-w-0 p-6">
        <div className="max-w-[1400px] mx-auto">
          {/* Page Header */}
          <header className="flex items-center justify-between gap-4 mb-6">
            <div>
              <h1 className="text-[24px] font-bold leading-8 tracking-[-0.02em] text-[#0b1c30]">
                Operational Loops
              </h1>
              <p className="text-[14px] leading-5 text-[#464555] mt-1">
                Create, schedule, and govern recurring AI-to-n8n workflows
              </p>
            </div>
            <button
              type="button"
              onClick={() => setIsCreateOpen(true)}
              className="inline-flex items-center gap-1.5 h-9 px-4 rounded-lg bg-[#4f46e5] text-white text-[13px] font-medium hover:bg-[#3525cd] transition-colors shrink-0 cursor-pointer"
            >
              <Plus size={16} />
              <span>New Loop</span>
            </button>
          </header>

          {notice && (
            <div
              role="status"
              className={`mb-4 px-4 py-2.5 rounded-lg border text-[13px] flex items-center justify-between gap-3 ${
                notice.type === 'error'
                  ? 'bg-[#ffdad6] border-[#ba1a1a]/30 text-[#93000a]'
                  : 'bg-[#eff4ff] border-[#4f46e5]/25 text-[#3525cd]'
              }`}
            >
              <span className="flex items-center gap-2">
                {notice.type === 'error' && <AlertCircle size={15} />}
                {notice.text}
              </span>
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="opacity-70 hover:opacity-100 cursor-pointer"
                aria-label="Dismiss notice"
              >
                <X size={14} />
              </button>
            </div>
          )}

          {/* Two-Pane Split Workspace */}
          <div className="flex flex-col lg:flex-row gap-4 items-start">
            {/* Left Pane (~62% width) */}
            <section className="w-full lg:w-[62%] min-w-0 space-y-4">
              {/* Domain Filter Bar & Search */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                  aria-label="Domain Filters"
                  className="flex flex-wrap items-center gap-2"
                  role="tablist"
                >
                  {DOMAIN_FILTERS.map((filter) => {
                    const isActive = activeFilter === filter.id;
                    return (
                      <button
                        key={filter.id}
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        onClick={() => setActiveFilter(filter.id)}
                        className={`px-3 py-1.5 rounded-full text-[13px] font-medium transition-colors cursor-pointer ${
                          isActive
                            ? 'bg-[#e2dfff]/70 text-[#3525cd] border border-[#3525cd]/30'
                            : 'bg-white text-[#464555] border border-[#c7c4d8] hover:bg-[#eff4ff]'
                        }`}
                      >
                        {filter.label}
                      </button>
                    );
                  })}
                </div>

                {/* Search Input */}
                <div className="relative w-full sm:w-56">
                  <Search
                    size={15}
                    className="text-[#464555] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  />
                  <input
                    id="loop-search"
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search loops..."
                    className="w-full h-8 pl-8 pr-3 rounded-lg bg-white border border-[#c7c4d8] text-[13px] text-[#0b1c30] placeholder:text-[#464555] focus:outline-none focus:ring-2 focus:ring-[#4f46e5] focus:border-[#4f46e5]"
                  />
                </div>
              </div>

              {/* Loops Data Table */}
              <div className="bg-white border border-[#c7c4d8] rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-[#f8f9ff] border-b border-[#c7c4d8]">
                        <th className="py-2.5 px-4 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#464555]">
                          Loop Name
                        </th>
                        <th className="py-2.5 px-3 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#464555]">
                          Role Scope
                        </th>
                        <th className="py-2.5 px-3 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#464555]">
                          Schedule
                        </th>
                        <th className="py-2.5 px-3 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#464555]">
                          Status
                        </th>
                        <th className="py-2.5 px-4 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#464555] text-right">
                          Actions
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#c7c4d8]/70">
                      {filteredLoops.map((loop) => {
                        const isSelected = selectedLoop?.id === loop.id;
                        const isBusy = busyLoopId === loop.id;
                        const isActive = loop.status === 'ACTIVE';

                        return (
                          <tr
                            key={loop.id}
                            onClick={() => setSelectedId(loop.id)}
                            className={`cursor-pointer transition-colors ${
                              isSelected
                                ? 'bg-[#e2dfff]/35 hover:bg-[#e2dfff]/45'
                                : 'hover:bg-[#f8f9ff]'
                            }`}
                          >
                            <td className="py-2.5 px-4 text-[14px] font-semibold text-[#0b1c30]">
                              {loop.name}
                            </td>
                            <td className="py-2.5 px-3">
                              <span className="inline-flex items-center px-2 py-0.5 rounded bg-[#e5eeff] text-[#464555] text-[12px] font-medium">
                                {loop.roleScope}
                              </span>
                            </td>
                            <td className="py-2.5 px-3 text-[13px] text-[#464555] tabular-nums">
                              {loop.scheduleLabel}
                            </td>
                            <td className="py-2.5 px-3">
                              {isActive ? (
                                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#eff4ff] text-[#3525cd] text-[12px] font-medium">
                                  <span className="w-1.5 h-1.5 rounded-full bg-[#4f46e5]" />
                                  Active
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#ffdbcc]/70 text-[#7b2f00] text-[12px] font-medium">
                                  <span className="w-1.5 h-1.5 rounded-full bg-[#a44100]" />
                                  Paused
                                </span>
                              )}
                            </td>
                            <td
                              className="py-2.5 px-4 text-right whitespace-nowrap"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleTogglePause(loop)}
                                className="text-[12px] font-medium text-[#464555] hover:text-[#0b1c30] px-2 py-1 rounded hover:bg-[#eff4ff] transition-colors cursor-pointer disabled:opacity-50"
                              >
                                {isActive ? 'Pause' : 'Resume'}
                              </button>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleRunNow(loop)}
                                className="text-[12px] font-medium text-[#3525cd] hover:text-[#3323cc] px-2 py-1 rounded hover:bg-[#e2dfff]/50 transition-colors ml-1 cursor-pointer disabled:opacity-50"
                              >
                                Run Now
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                      {filteredLoops.length === 0 && (
                        <tr>
                          <td
                            colSpan={5}
                            className="py-8 px-4 text-center text-[13px] text-[#464555]"
                          >
                            No operational loops match the current filter.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* Right Pane (~38% width): Pinned Inspector Card */}
            <aside className="w-full lg:w-[38%] min-w-0">
              {selectedLoop ? (
                <div className="bg-white border border-[#c7c4d8] rounded-xl p-4 sticky top-6">
                  {/* Card Header */}
                  <div className="flex items-start justify-between gap-3 pb-4 border-b border-[#c7c4d8]/70">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h2 className="text-[16px] font-semibold leading-6 tracking-[-0.01em] text-[#0b1c30]">
                          {selectedLoop.name}
                        </h2>
                        {selectedLoop.status === 'ACTIVE' ? (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#eff4ff] text-[#3525cd] text-[12px] font-medium">
                            <span className="w-1.5 h-1.5 rounded-full bg-[#4f46e5]" />
                            Active
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#ffdbcc]/70 text-[#7b2f00] text-[12px] font-medium">
                            <span className="w-1.5 h-1.5 rounded-full bg-[#a44100]" />
                            Paused
                          </span>
                        )}
                      </div>
                      <p className="text-[13px] text-[#464555] mt-1">
                        Scope: {selectedLoop.roleScope} · {selectedLoop.scheduleLabel}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busyLoopId === selectedLoop.id}
                      onClick={() => handleTogglePause(selectedLoop)}
                      className="h-8 px-3 rounded-lg bg-white border border-[#c7c4d8] text-[13px] font-medium text-[#0b1c30] hover:bg-[#f8f9ff] transition-colors shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      {busyLoopId === selectedLoop.id ? (
                        <Loader2 size={14} className="animate-spin" />
                      ) : selectedLoop.status === 'ACTIVE' ? (
                        'Pause Loop'
                      ) : (
                        'Resume Loop'
                      )}
                    </button>
                  </div>

                  {/* Compact Details Block */}
                  <div className="py-4 border-b border-[#c7c4d8]/70 space-y-2.5">
                    <div className="flex items-start justify-between gap-3">
                      <span className="text-[12px] font-medium text-[#464555] shrink-0">
                        n8n target host
                      </span>
                      <span className="text-[13px] font-medium text-[#0b1c30] text-right break-all">
                        {formatWebhookHost(selectedLoop)}
                      </span>
                    </div>
                    <div className="flex items-start justify-between gap-3">
                      <span className="text-[12px] font-medium text-[#464555] shrink-0">
                        Security
                      </span>
                      <span className="inline-flex items-center gap-1 text-[13px] font-medium text-[#0b1c30] text-right">
                        <ShieldCheck size={15} className="text-[#3525cd]" />
                        HMAC-SHA256 Signed
                      </span>
                    </div>
                    <div className="flex items-start justify-between gap-3">
                      <span className="text-[12px] font-medium text-[#464555] shrink-0">
                        Guardrail
                      </span>
                      <span className="text-[13px] text-[#0b1c30] text-right">
                        {selectedLoop.guardrailPolicy}
                      </span>
                    </div>
                  </div>

                  {/* Recent Runs Timeline */}
                  <div className="pt-4">
                    <div className="flex items-center justify-between mb-3">
                      <h3 className="text-[11px] font-semibold uppercase tracking-[0.04em] text-[#464555]">
                        Recent Runs
                      </h3>
                      <button
                        type="button"
                        disabled={busyLoopId === selectedLoop.id}
                        onClick={() => handleRunNow(selectedLoop)}
                        className="text-[12px] font-medium text-[#3525cd] hover:underline cursor-pointer disabled:opacity-50"
                      >
                        Run Now
                      </button>
                    </div>
                    <ul className="divide-y divide-[#c7c4d8]/60">
                      {(selectedLoop.runs || []).map((run) => {
                        const isOk = run.status === 'COMPLETED';
                        const hasTrace = Boolean(run.guardrailReason || run.errorMessage);
                        const isExpanded = expandedRunId === run.id;

                        return (
                          <li key={run.id} className="py-2.5">
                            <div
                              onClick={() =>
                                hasTrace && setExpandedRunId(isExpanded ? null : run.id)
                              }
                              className={`flex items-center justify-between gap-3 ${
                                hasTrace ? 'cursor-pointer' : ''
                              }`}
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span
                                  className={`w-2 h-2 rounded-full shrink-0 ${
                                    isOk ? 'bg-[#4f46e5]' : 'bg-[#ba1a1a]'
                                  }`}
                                />
                                <span className="text-[13px] text-[#0b1c30] truncate tabular-nums">
                                  {formatRunOutcome(run)}
                                </span>
                              </div>
                              <span className="text-[12px] font-medium text-[#464555] tabular-nums shrink-0">
                                {formatRunTime(run)}
                              </span>
                            </div>
                            {hasTrace && isExpanded && (
                              <div className="mt-2 p-2.5 rounded-lg bg-[#ffdad6]/60 border border-[#ba1a1a]/20 text-[12px] text-[#93000a]">
                                <div>{run.guardrailReason || run.errorMessage}</div>
                                <div className="mt-1 text-[11px] opacity-80 font-mono">
                                  idempotencyKey: {run.idempotencyKey}
                                </div>
                              </div>
                            )}
                          </li>
                        );
                      })}
                      {(!selectedLoop.runs || selectedLoop.runs.length === 0) && (
                        <li className="py-4 text-[13px] text-[#464555] text-center">
                          No runs recorded yet. Click Run Now to dispatch.
                        </li>
                      )}
                    </ul>
                  </div>
                </div>
              ) : null}
            </aside>
          </div>
        </div>
      </main>

      {/* New Loop Modal */}
      {isCreateOpen && (
        <div className="fixed inset-0 z-50 bg-[#0b1c30]/40 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white border border-[#c7c4d8] rounded-xl w-full max-w-lg p-5 shadow-xl">
            <div className="flex items-center justify-between pb-3 border-b border-[#c7c4d8]/70">
              <div>
                <h2 className="text-[16px] font-semibold text-[#0b1c30]">
                  Create Operational Loop
                </h2>
                <p className="text-[12px] text-[#464555]">
                  Schedule a signed HTTPS n8n workflow with RBAC &amp; guardrails
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsCreateOpen(false)}
                className="text-[#464555] hover:text-[#0b1c30] p-1 cursor-pointer"
                aria-label="Close modal"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleCreateLoop} className="mt-4 space-y-3.5">
              <div>
                <label className="block text-[12px] font-medium text-[#464555] mb-1">
                  Quick Template
                </label>
                <select
                  onChange={(e) => handleApplyTemplate(Number(e.target.value))}
                  className="w-full h-9 px-3 rounded-lg bg-[#f8f9ff] border border-[#c7c4d8] text-[13px] text-[#0b1c30]"
                >
                  {LOOP_TEMPLATES.map((tpl, idx) => (
                    <option key={tpl.label} value={idx}>
                      {tpl.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-[12px] font-medium text-[#464555] mb-1">
                  Loop Name
                </label>
                <input
                  required
                  type="text"
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  className="w-full h-9 px-3 rounded-lg bg-white border border-[#c7c4d8] text-[13px] text-[#0b1c30]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[12px] font-medium text-[#464555] mb-1">
                    Role Scope
                  </label>
                  <select
                    value={formRoleScope}
                    onChange={(e) => {
                      const val = e.target.value as LoopRoleScope;
                      setFormRoleScope(val);
                      const map: Record<LoopRoleScope, LoopDomain> = {
                        finance: 'finance',
                        client: 'merchant',
                        sales_rep: 'growth',
                        delivery_lead: 'delivery',
                        super_admin: 'platform',
                      };
                      setFormDomain(map[val]);
                    }}
                    className="w-full h-9 px-3 rounded-lg bg-white border border-[#c7c4d8] text-[13px] text-[#0b1c30]"
                  >
                    <option value="finance">finance (CA / Recon)</option>
                    <option value="client">client (Merchant)</option>
                    <option value="sales_rep">sales_rep (Growth)</option>
                    <option value="delivery_lead">delivery_lead (Delivery)</option>
                    <option value="super_admin">super_admin (Founder)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[12px] font-medium text-[#464555] mb-1">
                    Cron Schedule
                  </label>
                  <input
                    required
                    type="text"
                    value={formCron}
                    onChange={(e) => setFormCron(e.target.value)}
                    placeholder="0 21 * * *"
                    className="w-full h-9 px-3 rounded-lg bg-white border border-[#c7c4d8] text-[13px] text-[#0b1c30] font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[12px] font-medium text-[#464555] mb-1">
                  n8n Webhook URL (HTTPS allowlisted)
                </label>
                <input
                  required
                  type="url"
                  value={formWebhookUrl}
                  onChange={(e) => setFormWebhookUrl(e.target.value)}
                  placeholder="https://hooks.n8n.dukaanops.in/khata-recon"
                  className="w-full h-9 px-3 rounded-lg bg-white border border-[#c7c4d8] text-[13px] text-[#0b1c30]"
                />
              </div>

              <div>
                <label className="block text-[12px] font-medium text-[#464555] mb-1">
                  Guardrail Policy
                </label>
                <input
                  type="text"
                  value={formGuardrail}
                  onChange={(e) => setFormGuardrail(e.target.value)}
                  className="w-full h-9 px-3 rounded-lg bg-white border border-[#c7c4d8] text-[13px] text-[#0b1c30]"
                />
              </div>

              {formError && (
                <div className="p-2.5 rounded-lg bg-[#ffdad6] text-[#93000a] text-[12px] flex items-center gap-2">
                  <AlertCircle size={14} />
                  <span>{formError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#c7c4d8]/60">
                <button
                  type="button"
                  onClick={() => setIsCreateOpen(false)}
                  className="h-9 px-3.5 rounded-lg border border-[#c7c4d8] text-[13px] font-medium text-[#464555] hover:bg-[#f8f9ff] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isCreating}
                  className="h-9 px-4 rounded-lg bg-[#4f46e5] text-white text-[13px] font-medium hover:bg-[#3525cd] disabled:opacity-50 cursor-pointer"
                >
                  {isCreating ? 'Scheduling...' : 'Activate Loop'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default OperationalLoopsConsole;
