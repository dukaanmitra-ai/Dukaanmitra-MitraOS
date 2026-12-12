import fs from "node:fs";
import path from "node:path";
import React from "react";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { HelmetProvider } from "react-helmet-async";
import { brandColors } from "../../apps/shared-ui/src/design-tokens";
import { Input } from "../../components/ui/Input";
import { Card } from "../../components/ui/Card";
import { Button } from "../../components/ui/Button";
import { StatWidget } from "../../components/ui/StatWidget";
import Contact from "../../components/Contact";

/**
 * WCAG 2.2 relative luminance & contrast ratio helpers
 * https://www.w3.org/TR/WCAG22/#dfn-relative-luminance
 */
function parseHex(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length !== 6) {
    throw new Error(`Expected 6-digit hex color, got "${hex}"`);
  }
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return [r, g, b];
}

function linearize(channel: number): number {
  return channel <= 0.04045
    ? channel / 12.92
    : Math.pow((channel + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map(linearize);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssVar(cssText: string, varName: string): string {
  const match = cssText.match(new RegExp(`${varName}\\s*:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) {
    throw new Error(`CSS variable ${varName} not found in index.css`);
  }
  return match[1];
}

describe("WCAG 2.2 AA Contrast Tokens", () => {
  it("verifies all semantic tokens in design-tokens.ts meet >= 4.5:1 on white", () => {
    expect(contrastRatio(brandColors.semantic.success, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(brandColors.semantic.success, "#fafbfd")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(brandColors.semantic.success, brandColors.primary.paper)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(brandColors.semantic.warning, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(brandColors.semantic.error, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(brandColors.semantic.info, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(brandColors.primary.ink, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(brandColors.secondary.slate, "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });

  it("verifies CSS contrast tokens in index.css meet WCAG 2.2 AA thresholds", () => {
    const cssPath = path.resolve(__dirname, "../../index.css");
    const cssText = fs.readFileSync(cssPath, "utf8");

    const surface = extractCssVar(cssText, "--color-surface");
    const outlineVariant = extractCssVar(cssText, "--color-outline-variant");
    const textMuted = extractCssVar(cssText, "--color-text-muted");
    const textError = extractCssVar(cssText, "--color-text-error");
    const borderControl = extractCssVar(cssText, "--color-border-control");

    expect(contrastRatio(outlineVariant, surface)).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(textMuted, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(textError, "#ffffff")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(borderControl, "#ffffff")).toBeGreaterThanOrEqual(3.0);
  });

  it("verifies audited UI primitive and live-site color pairs meet AA thresholds", () => {
    // Text pairs (>= 4.5:1)
    expect(contrastRatio("#475569", "#ffffff")).toBeGreaterThanOrEqual(4.5); // slate-600 on white
    expect(contrastRatio("#be123c", "#ffffff")).toBeGreaterThanOrEqual(4.5); // rose-700 on white
    expect(contrastRatio("#be123c", "#fff1f2")).toBeGreaterThanOrEqual(4.5); // rose-700 on rose-50
    expect(contrastRatio("#64748b", "#f8fafc")).toBeGreaterThanOrEqual(4.5); // slate-500 on slate-50
    expect(contrastRatio("#047857", "#ecfdf5")).toBeGreaterThanOrEqual(4.5); // emerald-700 on emerald-50
    expect(contrastRatio("#15803d", "#ffffff")).toBeGreaterThanOrEqual(4.5); // green-700 on white
    expect(contrastRatio("#9a5520", "#ffffff")).toBeGreaterThanOrEqual(4.5); // burnt-amber button with white text

    // Non-text UI boundary pairs (>= 3.0:1)
    expect(contrastRatio("#64748b", "#ffffff")).toBeGreaterThanOrEqual(3.0); // slate-500 control border
    expect(contrastRatio("#4f46e5", "#ffffff")).toBeGreaterThanOrEqual(3.0); // indigo-600 focus ring
  });
});

describe("WCAG 2.2 AA Shared UI Primitives", () => {
  it("renders Input with AA-compliant label, border, placeholder, focus ring, helper, and error classes without text opacity", () => {
    const { rerender } = render(
      <Input
        label="Email Address"
        placeholder="amit@sharmastore.in"
        helperText="Use your registered store email"
        leftIcon={<span data-testid="left-icon">@</span>}
      />,
    );

    const label = screen.getByText("Email Address");
    expect(label.className).toContain("text-slate-600");
    expect(label.className).not.toContain("text-slate-400");

    const input = screen.getByPlaceholderText("amit@sharmastore.in");
    expect(input.className).toContain("border-slate-500");
    expect(input.className).toContain("placeholder:text-slate-500");
    expect(input.className).toContain("focus:ring-indigo-600");
    expect(input.className).not.toContain("border-slate-100");
    expect(input.className).not.toContain("placeholder:text-slate-300");

    const helper = screen.getByText("Use your registered store email");
    expect(helper.className).toContain("text-slate-600");
    expect(helper.className).not.toContain("opacity-");

    rerender(
      <Input
        label="Secure Password"
        error="Please fill in all required fields."
      />,
    );

    const alert = screen.getByRole("alert");
    expect(alert.className).toContain("text-rose-700");
    expect(alert.className).not.toContain("text-rose-500");
  });

  it("renders Card.Description with text-slate-600 and no opacity modifier", () => {
    render(
      <Card>
        <Card.Description>Sign in to manage your store.</Card.Description>
      </Card>,
    );

    const desc = screen.getByText("Sign in to manage your store.");
    expect(desc.className).toContain("text-slate-600");
    expect(desc.className).not.toContain("opacity-");
  });

  it("renders outline Button with border-slate-500 and visible focus-visible ring", () => {
    render(<Button variant="outline">Explore Demo</Button>);

    const btn = screen.getByRole("button", { name: "Explore Demo" });
    expect(btn.className).toContain("border-slate-500");
    expect(btn.className).not.toContain("border-slate-200");
    expect(btn.className).toContain("focus-visible:ring-indigo-600");
  });

  it("renders StatWidget with text-slate-600 label and AA trend pill colors", () => {
    const { rerender } = render(
      <StatWidget
        label="Monthly Revenue"
        value="₹4,82,500"
        icon={<span>₹</span>}
        trend={{ value: 14.2, isUp: true }}
      />,
    );

    const label = screen.getByText("Monthly Revenue");
    expect(label.className).toContain("text-slate-600");
    expect(label.className).not.toContain("text-slate-400");

    const upTrend = screen.getByText("14.2%");
    expect(upTrend.className).toContain("text-emerald-700");
    expect(upTrend.className).not.toContain("text-emerald-600");

    rerender(
      <StatWidget
        label="Monthly Revenue"
        value="₹4,82,500"
        icon={<span>₹</span>}
        trend={{ value: 3.1, isUp: false }}
      />,
    );

    const downTrend = screen.getByText("3.1%");
    expect(downTrend.className).toContain("text-rose-700");
    expect(downTrend.className).not.toContain("text-rose-600");
  });

  it("renders Contact WhatsApp link with text-green-700", () => {
    render(
      <HelmetProvider>
        <Contact />
      </HelmetProvider>,
    );

    const link = screen.getByRole("link", { name: /Chat with DukaanMitra/i });
    expect(link.className).toContain("text-green-700");
    expect(link.className).not.toContain("text-green-600");
  });
});
