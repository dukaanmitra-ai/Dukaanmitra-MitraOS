import React, { useState } from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import { SkipLink } from "../../components/ui/SkipLink";
import { DisclosureButton } from "../../components/ui/DisclosureButton";
import { ChecklistRow } from "../../components/ui/ChecklistRow";
import { RetailAiWiki } from "../../components/RetailAiWiki";

describe("Accessibility primitives", () => {
  it("SkipLink renders sr-only link targeting #main-content and focuses main on activation", () => {
    render(
      <div>
        <SkipLink />
        <main id="main-content" tabIndex={-1}>
          Main body
        </main>
      </div>,
    );

    const link = screen.getByRole("link", { name: "Skip to main content" });
    expect(link.getAttribute("href")).toBe("#main-content");
    expect(link.className).toContain("sr-only");
    expect(link.className).toContain("focus:not-sr-only");

    const main = document.getElementById("main-content");
    expect(main).not.toBeNull();
    if (main) {
      main.scrollIntoView = vi.fn();
    }
    fireEvent.click(link);
    expect(document.activeElement).toBe(main);
  });

  it("DisclosureButton exposes aria-expanded and aria-controls and toggles cleanly", () => {
    const Harness = () => {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <DisclosureButton
            expanded={open}
            controlsId="panel-1"
            onClick={() => setOpen((prev) => !prev)}
          >
            Toggle details
          </DisclosureButton>
          {open && <div id="panel-1">Expanded content</div>}
        </div>
      );
    };

    render(<Harness />);
    const btn = screen.getByRole("button", { name: "Toggle details" });
    expect(btn.getAttribute("type")).toBe("button");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(btn.getAttribute("aria-controls")).toBe("panel-1");

    fireEvent.click(btn);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Expanded content")).toBeTruthy();
  });

  it("ChecklistRow toggles checkbox once when clicking the text label without double-firing", () => {
    const onChange = vi.fn();
    render(
      <ChecklistRow
        id="check-1"
        checked={false}
        label="Verify canonical tags"
        onChange={onChange}
      />,
    );

    const checkbox = screen.getByRole("checkbox", {
      name: "Verify canonical tags",
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(screen.getByText("Verify canonical tags"));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("RetailAiWiki renders FAQ questions as native heading buttons with aria-expanded", () => {
    render(
      <HelmetProvider>
        <MemoryRouter>
          <RetailAiWiki />
        </MemoryRouter>
      </HelmetProvider>,
    );

    const button = screen.getByRole("button", {
      name: /What is AI billing for Inventory Businesss\?/i,
    });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    const controlsId = button.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();

    fireEvent.click(button);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(controlsId!)).not.toBeNull();
  });
});
