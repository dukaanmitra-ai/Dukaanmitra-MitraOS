import React from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import { Input } from "../../components/ui/Input";
import { Select } from "../../components/ui/Select";
import { Textarea } from "../../components/ui/Textarea";
import { Button } from "../../components/ui/Button";
import Contact from "../../components/Contact";
import { LoginPage } from "../../components/LoginPage";
import { AuthModal } from "../../components/ui/AuthModal";

describe("Accessible form and icon-button primitives", () => {
  it("associates visible labels with Input, Select, and Textarea via htmlFor/id", () => {
    render(
      <div>
        <Input label="Shop Name" placeholder="Sharma Kirana" />
        <Select label="State">
          <option value="RJ">Rajasthan</option>
          <option value="UP">Uttar Pradesh</option>
        </Select>
        <Textarea label="Notes" placeholder="Enter notes" />
      </div>,
    );

    const input = screen.getByLabelText("Shop Name");
    const select = screen.getByLabelText("State");
    const textarea = screen.getByLabelText("Notes");

    expect(input.tagName).toBe("INPUT");
    expect(select.tagName).toBe("SELECT");
    expect(textarea.tagName).toBe("TEXTAREA");

    expect(input.id).toBeTruthy();
    expect(select.id).toBeTruthy();
    expect(textarea.id).toBeTruthy();
  });

  it("supports aria-invalid and aria-describedby for error and helper text", () => {
    render(
      <div>
        <Input label="Phone" error="Invalid phone" />
        <Select label="City" helperText="Choose your primary city">
          <option value="Jaipur">Jaipur</option>
        </Select>
        <Textarea label="Details" error="Required field" />
      </div>,
    );

    const phone = screen.getByLabelText("Phone");
    expect(phone.getAttribute("aria-invalid")).toBe("true");
    expect(phone.getAttribute("aria-describedby")).toBe(`${phone.id}-error`);

    const city = screen.getByLabelText("City");
    expect(city.getAttribute("aria-invalid")).toBeNull();
    expect(city.getAttribute("aria-describedby")).toBe(`${city.id}-helper`);

    const details = screen.getByLabelText("Details");
    expect(details.getAttribute("aria-invalid")).toBe("true");
    expect(details.getAttribute("aria-describedby")).toBe(`${details.id}-error`);
  });

  it("defaults Button type to button and hides decorative icons inside icon buttons", () => {
    render(
      <div>
        <Button>Save</Button>
        <Button size="icon" aria-label="Close modal">
          <svg data-testid="close-svg" />
        </Button>
      </div>,
    );

    const standardBtn = screen.getByRole("button", { name: "Save" });
    expect(standardBtn.getAttribute("type")).toBe("button");

    const iconBtn = screen.getByRole("button", { name: "Close modal" });
    expect(iconBtn.getAttribute("type")).toBe("button");
    const iconWrapper = screen.getByTestId("close-svg").parentElement;
    expect(iconWrapper?.getAttribute("aria-hidden")).toBe("true");
  });

  it("exposes accessible labels on migrated Contact, LoginPage, and AuthModal controls", () => {
    const onClose = vi.fn();
    render(
      <HelmetProvider>
        <MemoryRouter>
          <Contact />
          <LoginPage />
          <AuthModal isOpen={true} onClose={onClose} />
        </MemoryRouter>
      </HelmetProvider>,
    );

    expect(screen.getByLabelText("Your Name or Shop Name").tagName).toBe("INPUT");
    expect(screen.getByLabelText("WhatsApp Number").tagName).toBe("INPUT");
    expect(screen.getByLabelText("How can we help you grow?").tagName).toBe("TEXTAREA");
    expect(screen.getByLabelText("Mobile / Email").tagName).toBe("INPUT");
    expect(screen.getByLabelText("PIN / Password").tagName).toBe("INPUT");

    const closeBtn = screen.getByRole("button", { name: "Close authentication modal" });
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("enforces compile-time accessible naming via TypeScript discriminated unions", () => {
    // Compile-time negative checks verified by `tsc --noEmit`:
    const _compileChecks = () => (
      <>
        {/* @ts-expect-error Input requires label, aria-label, or aria-labelledby */}
        <Input placeholder="Unlabeled" />
        {/* @ts-expect-error Select requires label, aria-label, or aria-labelledby */}
        <Select>
          <option value="a">A</option>
        </Select>
        {/* @ts-expect-error Textarea requires label, aria-label, or aria-labelledby */}
        <Textarea placeholder="Unlabeled" />
        {/* @ts-expect-error Icon Button requires aria-label or aria-labelledby */}
        <Button size="icon">
          <span>X</span>
        </Button>
      </>
    );

    expect(typeof _compileChecks).toBe("function");
  });
});
