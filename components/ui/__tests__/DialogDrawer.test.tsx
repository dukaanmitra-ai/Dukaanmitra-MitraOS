import React, { useState } from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from "../Dialog";
import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  DrawerDescription,
  DrawerClose,
} from "../Drawer";
import { AuthModal } from "../AuthModal";

function TestDialogHarness() {
  const [open, setOpen] = useState(false);

  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open Test Dialog
      </button>
      <button type="button">Background Action</button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Confirm Merchant Action</DialogTitle>
          <DialogDescription>
            Review details before continuing.
          </DialogDescription>
          <button type="button">Primary Action</button>
          <DialogClose asChild>
            <button type="button" aria-label="Close test dialog">
              ✕
            </button>
          </DialogClose>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function TestDrawerHarness() {
  const [open, setOpen] = useState(false);

  return (
    <div>
      <button
        type="button"
        aria-label="Open navigation menu"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        Menu
      </button>
      <a href="#main">Main Page Link</a>

      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerContent side="right">
          <DrawerTitle>Mobile Navigation</DrawerTitle>
          <DrawerDescription className="sr-only">
            Site navigation links
          </DrawerDescription>
          <DrawerClose asChild>
            <button type="button" aria-label="Close navigation menu">
              ✕
            </button>
          </DrawerClose>
          <nav>
            <a href="/features">Features</a>
            <a href="/pricing">Pricing</a>
          </nav>
        </DrawerContent>
      </Drawer>
    </div>
  );
}

describe("Shared Radix Dialog primitive", () => {
  it("exposes role=dialog, aria-modal, and accessible name via DialogTitle", async () => {
    render(<TestDialogHarness />);

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const trigger = screen.getByRole("button", { name: "Open Test Dialog" });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", {
      name: "Confirm Merchant Action",
    });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAttribute("aria-labelledby");
    expect(dialog).toHaveAttribute("aria-describedby");
  });

  it("moves focus inside the dialog and traps Tab and Shift+Tab", async () => {
    render(<TestDialogHarness />);

    const trigger = screen.getByRole("button", { name: "Open Test Dialog" });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", {
      name: "Confirm Merchant Action",
    });
    const primaryBtn = screen.getByRole("button", { name: "Primary Action" });
    const closeBtn = screen.getByRole("button", { name: "Close test dialog" });

    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    // Focus last focusable element and press Tab -> Radix FocusScope wraps to first
    closeBtn.focus();
    expect(document.activeElement).toBe(closeBtn);
    fireEvent.keyDown(closeBtn, { key: "Tab", code: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Focus first focusable element and press Shift+Tab -> Radix FocusScope wraps to last
    primaryBtn.focus();
    expect(document.activeElement).toBe(primaryBtn);
    fireEvent.keyDown(primaryBtn, {
      key: "Tab",
      code: "Tab",
      shiftKey: true,
    });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("dismisses on Escape and restores focus to the triggering button", async () => {
    render(<TestDialogHarness />);

    const trigger = screen.getByRole("button", { name: "Open Test Dialog" });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", {
      name: "Confirm Merchant Action",
    });

    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it("dismisses via labeled close button and restores focus to the trigger", async () => {
    render(<TestDialogHarness />);

    const trigger = screen.getByRole("button", { name: "Open Test Dialog" });
    trigger.focus();
    fireEvent.click(trigger);

    const closeBtn = await screen.findByRole("button", {
      name: "Close test dialog",
    });
    fireEvent.click(closeBtn);

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });
});

describe("Shared Radix Drawer primitive", () => {
  it("unmounts offscreen drawer links when closed and toggles aria-expanded", async () => {
    render(<TestDrawerHarness />);

    const trigger = screen.getByRole("button", {
      name: "Open navigation menu",
    });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Features" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Pricing" })).not.toBeInTheDocument();

    trigger.focus();
    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const drawer = await screen.findByRole("dialog", {
      name: "Mobile Navigation",
    });
    expect(drawer).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Features" })).toBeInTheDocument();

    // Escape dismisses drawer, unmounts links, updates aria-expanded, and restores focus
    fireEvent.keyDown(drawer, { key: "Escape", code: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("link", { name: "Features" })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });
});

describe("AuthModal accessibility", () => {
  it("renders accessible dialog with title, labeled close button, and Escape dismissal", async () => {
    const onClose = vi.fn();
    render(<AuthModal isOpen={true} onClose={onClose} />);

    const dialog = await screen.findByRole("dialog", {
      name: "Merchant Portal Sign In",
    });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute("aria-modal", "true");

    const closeBtn = screen.getByRole("button", {
      name: "Close authentication modal",
    });
    expect(closeBtn).toHaveAttribute("type", "button");

    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
