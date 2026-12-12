import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { HelmetProvider } from "react-helmet-async";
import { LiveRegion } from "../../components/ui/LiveRegion";
import { StatusBanner } from "../../components/ui/StatusBanner";
import { MunimChatWidget } from "../../components/MunimChatWidget";
import { AuthModal } from "../../components/ui/AuthModal";
import { LoginPage } from "../../components/LoginPage";
import Contact from "../../components/Contact";

vi.mock("../../firebase", () => ({
  isFirebaseConfigured: false,
  firebaseConfigStatus: {
    isConfigured: false,
    error: "Firebase environment variables are not configured.",
  },
  getFirebaseAuth: vi.fn(() => ({})),
}));

vi.mock("firebase/auth", () => ({
  GoogleAuthProvider: vi.fn(),
  signInWithPopup: vi.fn(),
  signInWithRedirect: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  sendPasswordResetEmail: vi.fn().mockResolvedValue(undefined),
  updateProfile: vi.fn(),
}));

describe("LiveRegion primitive", () => {
  it("stays mounted when empty with polite status defaults", () => {
    render(<LiveRegion data-testid="live" />);
    const region = screen.getByTestId("live");
    expect(region).toBeInTheDocument();
    expect(region).toHaveAttribute("role", "status");
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toHaveAttribute("aria-atomic", "true");
  });

  it("uses assertive defaults for alert role and additions text for log role", () => {
    render(
      <>
        <LiveRegion role="alert" data-testid="alert-live">
          Error occurred
        </LiveRegion>
        <LiveRegion role="log" data-testid="log-live">
          New message
        </LiveRegion>
      </>,
    );

    const alertRegion = screen.getByTestId("alert-live");
    expect(alertRegion).toHaveAttribute("role", "alert");
    expect(alertRegion).toHaveAttribute("aria-live", "assertive");
    expect(alertRegion).toHaveAttribute("aria-atomic", "true");

    const logRegion = screen.getByTestId("log-live");
    expect(logRegion).toHaveAttribute("role", "log");
    expect(logRegion).toHaveAttribute("aria-live", "polite");
    expect(logRegion).toHaveAttribute("aria-relevant", "additions text");
    expect(logRegion).toHaveAttribute("aria-atomic", "false");
  });
});

describe("StatusBanner primitive", () => {
  it("supports error, warning, success, and info semantic variants", () => {
    render(
      <>
        <StatusBanner variant="error" data-testid="err">
          Failed
        </StatusBanner>
        <StatusBanner variant="warning" data-testid="warn-polite">
          Warning polite
        </StatusBanner>
        <StatusBanner variant="warning" role="alert" data-testid="warn-assertive">
          Warning assertive
        </StatusBanner>
        <StatusBanner variant="success" data-testid="ok">
          Saved
        </StatusBanner>
        <StatusBanner variant="info" data-testid="info">
          Heads up
        </StatusBanner>
      </>,
    );

    expect(screen.getByTestId("err")).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("err")).toHaveAttribute("aria-live", "assertive");
    expect(screen.getByTestId("err")).toHaveAttribute("aria-atomic", "true");

    expect(screen.getByTestId("warn-polite")).toHaveAttribute("role", "status");
    expect(screen.getByTestId("warn-polite")).toHaveAttribute("aria-live", "polite");

    expect(screen.getByTestId("warn-assertive")).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("warn-assertive")).toHaveAttribute("aria-live", "assertive");

    expect(screen.getByTestId("ok")).toHaveAttribute("role", "status");
    expect(screen.getByTestId("ok")).toHaveAttribute("aria-live", "polite");
    expect(screen.getByTestId("ok")).toHaveAttribute("aria-atomic", "true");

    expect(screen.getByTestId("info")).toHaveAttribute("role", "status");
    expect(screen.getByTestId("info")).toHaveAttribute("aria-live", "polite");
    expect(screen.getByTestId("info")).toHaveAttribute("aria-atomic", "true");
  });

  it("remains mounted in the DOM when empty before dynamic content arrives", () => {
    const { rerender } = render(<StatusBanner variant="error" data-testid="persist" />);
    const banner = screen.getByTestId("persist");
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveTextContent("");
    expect(banner).toHaveAttribute("role", "alert");

    rerender(
      <StatusBanner variant="error" data-testid="persist">
        Invalid credentials
      </StatusBanner>,
    );
    expect(banner).toHaveTextContent("Invalid credentials");
  });
});

describe("MunimChatWidget accessibility live regions", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("exposes role=log on messages, persistent role=status for typing, and role=alert on error bubbles without double live announcements or focus loss", async () => {
    let resolveFetch: (value: unknown) => void;
    global.fetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    ) as unknown as typeof fetch;

    render(
      <MemoryRouter>
        <MunimChatWidget />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: /open munim ai chat/i }));

    const logRegion = screen.getByRole("log");
    expect(logRegion).toHaveAttribute("aria-live", "polite");
    expect(logRegion).toHaveAttribute("aria-relevant", "additions text");

    // Persistent status region exists before sending and is outside role="log"
    const statusRegion = screen.getByRole("status");
    expect(statusRegion).toBeInTheDocument();
    expect(logRegion).not.toContainElement(statusRegion);
    expect(statusRegion).toHaveTextContent("");

    const input = screen.getByLabelText(/ask munim ai a question/i);
    input.focus();
    fireEvent.change(input, { target: { value: "Pricing kya hai?" } });
    fireEvent.submit(input.closest("form")!);

    // Typing indicator announced via persistent status region
    expect(statusRegion).toHaveTextContent("Munim AI likh raha hai...");

    // Resolve with error response
    await act(async () => {
      resolveFetch!({
        ok: false,
        json: async () => ({ error: "Server busy, try again." }),
      });
    });

    const alertBubble = await screen.findByRole("alert");
    expect(alertBubble).toHaveTextContent("Server busy, try again.");
    // Wrapper around error bubble sets aria-live="off" to avoid Safari/VoiceOver double announcement
    expect(alertBubble.parentElement).toHaveAttribute("aria-live", "off");
    expect(statusRegion).toHaveTextContent("");
  });
});

describe("AuthModal accessibility live regions", () => {
  it("exposes role=status for Firebase warnings and success confirmations, and role=alert for auth errors", async () => {
    render(<AuthModal isOpen={true} onClose={vi.fn()} />);

    // Firebase warning rendered in status region
    const statusRegions = screen.getAllByRole("status");
    expect(
      statusRegions.some((el) =>
        el.textContent?.includes("Firebase environment variables are not configured."),
      ),
    ).toBe(true);

    // Persistent alert region exists before any error
    const alertRegion = screen.getByRole("alert");
    expect(alertRegion).toBeInTheDocument();
    expect(alertRegion).toHaveTextContent("");

    // Switch to forgot password and trigger validation error then success
    fireEvent.click(screen.getByRole("button", { name: /forgot password/i }));
    const emailInput = screen.getByPlaceholderText("name@store.com");
    emailInput.focus();
    fireEvent.submit(emailInput.closest("form")!);

    expect(alertRegion).toHaveTextContent("Please enter your email address.");
    expect(document.activeElement).toBe(emailInput);

    fireEvent.change(emailInput, { target: { value: "merchant@store.com" } });
    fireEvent.submit(emailInput.closest("form")!);

    await waitFor(() => {
      const updatedStatusRegions = screen.getAllByRole("status");
      expect(
        updatedStatusRegions.some((el) =>
          el.textContent?.includes("Password reset email sent! Check your inbox."),
        ),
      ).toBe(true);
    });
  });
});

describe("LoginPage accessibility live regions", () => {
  it("announces login errors via a persistent role=alert region without stealing focus", () => {
    render(
      <HelmetProvider>
        <MemoryRouter>
          <LoginPage />
        </MemoryRouter>
      </HelmetProvider>,
    );

    const alertRegion = screen.getByRole("alert");
    expect(alertRegion).toBeInTheDocument();
    expect(alertRegion).toHaveTextContent("");

    const submitButton = screen.getByRole("button", { name: /sign in to store/i });
    submitButton.focus();
    fireEvent.click(submitButton);

    expect(alertRegion).toHaveTextContent("Please enter email and password.");
    expect(document.activeElement).toBe(submitButton);
  });
});

describe("Contact accessibility live regions", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("announces form confirmation in a persistent role=status region before the 5-second timer clears it", () => {
    render(
      <HelmetProvider>
        <Contact />
      </HelmetProvider>,
    );

    // Persistent status region is mounted before form submission
    const statusRegion = screen.getByRole("status");
    expect(statusRegion).toBeInTheDocument();
    expect(statusRegion).toHaveAttribute("aria-live", "polite");
    expect(statusRegion).toHaveAttribute("aria-atomic", "true");
    expect(statusRegion).toHaveTextContent("");

    fireEvent.change(screen.getByPlaceholderText("Your Name or Shop Name"), {
      target: { value: "Sharma Kirana" },
    });
    fireEvent.change(screen.getByPlaceholderText("WhatsApp Number"), {
      target: { value: "9876543210" },
    });
    fireEvent.submit(screen.getByRole("button", { name: /send request/i }).closest("form")!);

    expect(statusRegion).toHaveTextContent("Thank You!");
    expect(statusRegion).toHaveTextContent(
      "We received your request. We'll connect with you on WhatsApp shortly.",
    );

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(statusRegion).toBeInTheDocument();
    expect(statusRegion).toHaveTextContent("");
  });
});
