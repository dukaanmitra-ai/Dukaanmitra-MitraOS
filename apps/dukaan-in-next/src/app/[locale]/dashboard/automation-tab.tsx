"use client";

import { useEffect, useState, useTransition } from "react";
import {
  Loader2,
  MessageSquare,
  Star,
  RefreshCw,
  Zap,
  Bell,
  ShieldCheck,
  Play,
} from "lucide-react";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";

interface AutomationTabProps {
  shopId: string;
}

interface StoreLoop {
  id: string;
  name: string;
  key: string;
  cronExpression: string;
  scheduleLabel: string;
  status: "ACTIVE" | "PAUSED" | "DRAFT" | "ERROR";
  guardrailPolicy: string;
}

const DEFAULT_STORE_LOOPS: Array<{
  key: string;
  name: string;
  description: string;
  cronExpression: string;
  scheduleLabel: string;
  webhookPath: string;
  defaultActive: boolean;
}> = [
  {
    key: "welcome_message",
    name: "New Customer Welcome",
    description:
      'Queue a draft "Namaste" greeting for every new first-time customer (maker-checker guarded).',
    cronExpression: "*/30 * * * *",
    scheduleLabel: "Every 30 mins",
    webhookPath: "/welcome-draft",
    defaultActive: true,
  },
  {
    key: "loyalty_triggers",
    name: "Loyalty Offers",
    description:
      "Prepare draft discount offers when a customer reaches 5 store visits.",
    cronExpression: "0 18 * * *",
    scheduleLabel: "Daily 18:00 IST",
    webhookPath: "/loyalty-draft",
    defaultActive: false,
  },
  {
    key: "winback_alerts",
    name: "Winback Reminders",
    description:
      "Alert you when a regular customer has not visited in 30 days.",
    cronExpression: "0 10 * * 1",
    scheduleLabel: "Mon 10:00 IST",
    webhookPath: "/winback-alert",
    defaultActive: true,
  },
  {
    key: "udhaar_reminders",
    name: "Soft Udhaar Reminders",
    description:
      'Generate draft "Convenience Check" reminders for pending balances.',
    cronExpression: "0 10 * * 1,4",
    scheduleLabel: "Mon & Thu 10:00",
    webhookPath: "/udhaar-draft",
    defaultActive: true,
  },
];

const CORE_API_BASE = (process.env.NEXT_PUBLIC_CORE_ENGINE_URL || "").replace(
  /\/$/,
  "",
);

export default function AutomationTab({ shopId }: AutomationTabProps) {
  const { toast } = useToast();
  const [isPending, startTransition] = useTransition();
  const [isLoading, setIsLoading] = useState(true);
  const [loopsByKey, setLoopsByKey] = useState<Record<string, StoreLoop>>({});

  useEffect(() => {
    let active = true;
    async function loadLoops() {
      setIsLoading(true);
      try {
        const res = await fetch(
          `${CORE_API_BASE}/api/loops?domain=merchant&storeId=${encodeURIComponent(shopId)}`,
          { credentials: "include", headers: { Accept: "application/json" } },
        );
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        const mapped: Record<string, StoreLoop> = {};
        if (Array.isArray(data.loops)) {
          for (const loop of data.loops) {
            const key =
              (loop.metadata && typeof loop.metadata.automationKey === "string"
                ? loop.metadata.automationKey
                : null) ||
              DEFAULT_STORE_LOOPS.find((d) => d.name === loop.name)?.key ||
              loop.id;
            mapped[key] = {
              id: loop.id,
              name: loop.name,
              key,
              cronExpression: loop.cronExpression,
              scheduleLabel: loop.scheduleLabel || loop.cronExpression,
              status: loop.status,
              guardrailPolicy:
                loop.guardrailPolicy ||
                "Draft-only, no direct consumer mutations",
            };
          }
        }
        if (active) setLoopsByKey(mapped);
      } catch {
        if (active) {
          const fallback: Record<string, StoreLoop> = {};
          for (const item of DEFAULT_STORE_LOOPS) {
            fallback[item.key] = {
              id: `loop_${shopId}_${item.key}`,
              name: item.name,
              key: item.key,
              cronExpression: item.cronExpression,
              scheduleLabel: item.scheduleLabel,
              status: item.defaultActive ? "ACTIVE" : "PAUSED",
              guardrailPolicy: "Draft-only, no direct consumer mutations",
            };
          }
          setLoopsByKey(fallback);
        }
      } finally {
        if (active) setIsLoading(false);
      }
    }
    if (shopId) {
      loadLoops();
    } else {
      setIsLoading(false);
    }
    return () => {
      active = false;
    };
  }, [shopId]);

  const toggleAutomationLoop = (
    template: (typeof DEFAULT_STORE_LOOPS)[number],
    enable: boolean,
  ) => {
    startTransition(async () => {
      try {
        const existing = loopsByKey[template.key];
        let updatedLoop: StoreLoop | null = null;

        if (existing && !existing.id.startsWith(`loop_${shopId}_`)) {
          const action = enable ? "resume" : "pause";
          const res = await fetch(
            `${CORE_API_BASE}/api/loops/${encodeURIComponent(existing.id)}/${action}`,
            {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                reason: enable ? "Resumed by merchant" : "Paused by merchant",
              }),
            },
          );
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `HTTP ${res.status}`);
          }
          const data = await res.json();
          updatedLoop = {
            ...existing,
            status: data.loop?.status || (enable ? "ACTIVE" : "PAUSED"),
          };
        } else {
          const res = await fetch(`${CORE_API_BASE}/api/loops`, {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: template.name,
              roleScope: "client",
              domain: "merchant",
              storeId: shopId,
              cronExpression: template.cronExpression,
              scheduleLabel: template.scheduleLabel,
              webhookUrl: `https://hooks.n8n.dukaanops.in${template.webhookPath}`,
              guardrailPolicy: "Draft-only, no direct consumer mutations",
              requiresApproval: true,
              metadata: { automationKey: template.key },
            }),
          });
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `HTTP ${res.status}`);
          }
          const data = await res.json();
          updatedLoop = {
            id: data.loop.id,
            name: data.loop.name,
            key: template.key,
            cronExpression: data.loop.cronExpression,
            scheduleLabel: data.loop.scheduleLabel || template.scheduleLabel,
            status: enable ? "ACTIVE" : "PAUSED",
            guardrailPolicy: data.loop.guardrailPolicy,
          };
          if (!enable) {
            await fetch(
              `${CORE_API_BASE}/api/loops/${encodeURIComponent(data.loop.id)}/pause`,
              { method: "POST", credentials: "include" },
            );
          }
        }

        if (updatedLoop) {
          setLoopsByKey((prev) => ({ ...prev, [template.key]: updatedLoop! }));
        }
        toast({
          title: enable ? "Operational Loop Active" : "Operational Loop Paused",
          description: `${template.name} updated via /api/loops.`,
        });
      } catch (e) {
        toast({
          title: "Loop Update Blocked",
          description:
            e instanceof Error ? e.message : "Failed to update operational loop.",
          variant: "destructive",
        });
      }
    });
  };

  const triggerLoopNow = (template: (typeof DEFAULT_STORE_LOOPS)[number]) => {
    const existing = loopsByKey[template.key];
    if (!existing) return;
    startTransition(async () => {
      try {
        const res = await fetch(
          `${CORE_API_BASE}/api/loops/${encodeURIComponent(existing.id)}/trigger`,
          {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              payload: { storeId: shopId, automationKey: template.key },
            }),
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        toast({
          title: "Draft Run Dispatched",
          description: `${template.name} queued (status: ${data.run?.status || "QUEUED"}).`,
        });
      } catch (e) {
        toast({
          title: "Trigger Failed",
          description:
            e instanceof Error ? e.message : "Failed to trigger store loop.",
          variant: "destructive",
        });
      }
    });
  };

  if (isLoading) {
    return (
      <div className="flex justify-center p-12">
        <Loader2 className="animate-spin text-primary" />
      </div>
    );
  }

  const icons = [MessageSquare, Star, RefreshCw, Bell];
  const headerTints = [
    "bg-primary/5",
    "bg-secondary/5",
    "bg-accent/5",
    "bg-success/5",
  ];
  const iconColors = [
    "text-primary",
    "text-secondary",
    "text-accent",
    "text-success",
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3 mb-2">
        <Zap className="text-primary fill-primary/20" size={24} />
        <h2 className="text-2xl font-black font-headline uppercase tracking-tighter">
          Apna Munim Operational Loops
        </h2>
      </div>
      <p className="text-muted-foreground text-sm font-medium italic">
        &ldquo;Aap dhanda sambhalein, system signed n8n draft loops chalayega.&rdquo;
      </p>

      <div className="grid gap-4 md:grid-cols-2">
        {DEFAULT_STORE_LOOPS.map((template, idx) => {
          const Icon = icons[idx % icons.length];
          const loop = loopsByKey[template.key];
          const isActive = loop ? loop.status === "ACTIVE" : template.defaultActive;

          return (
            <Card
              key={template.key}
              className="border-2 transition-all hover:border-primary/20 overflow-hidden"
            >
              <CardHeader className={`${headerTints[idx % headerTints.length]} pb-4`}>
                <div className="flex items-center justify-between">
                  <Icon className={iconColors[idx % iconColors.length]} size={20} />
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isPending}
                      onClick={() => triggerLoopNow(template)}
                      className="h-7 px-2 text-xs"
                    >
                      <Play size={12} className="mr-1" />
                      Run Now
                    </Button>
                    <Switch
                      checked={isActive}
                      onCheckedChange={(val) => toggleAutomationLoop(template, val)}
                      disabled={isPending}
                    />
                  </div>
                </div>
                <CardTitle className="text-lg font-bold mt-2">
                  {template.name}
                </CardTitle>
                <CardDescription className="text-xs">
                  {template.description}
                </CardDescription>
                <p className="text-[11px] text-muted-foreground pt-1">
                  Schedule: {loop?.scheduleLabel || template.scheduleLabel} ·
                  Guardrail: Draft-only
                </p>
              </CardHeader>
            </Card>
          );
        })}
      </div>

      <div className="mt-8 p-6 bg-card rounded-[2rem] border-2 border-dashed border-border flex items-center justify-center text-center">
        <div className="max-w-sm space-y-2">
          <ShieldCheck className="mx-auto text-muted-foreground/50" size={32} />
          <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
            Tenant-Isolated &amp; Maker-Checker Guarded
          </p>
          <p className="text-[11px] text-muted-foreground">
            Store loops are governed by /api/loops with HMAC-SHA256 n8n signing
            and never mutate external consumer channels without approval.
          </p>
        </div>
      </div>
    </div>
  );
}
