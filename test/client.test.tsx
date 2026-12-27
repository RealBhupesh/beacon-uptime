// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoginPage } from "../src/client/components/LoginPage";

afterEach(cleanup);

describe("LoginPage", () => {
  it("submits the entered password", async () => {
    const onLogin = vi.fn().mockResolvedValue(undefined);
    render(<LoginPage onLogin={onLogin} />);

    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Enter control room" }));

    expect(onLogin).toHaveBeenCalledWith("secret", "");
  });

  it("passes on a team member's username", async () => {
    const onLogin = vi.fn().mockResolvedValue(undefined);
    render(<LoginPage onLogin={onLogin} />);
    fireEvent.change(screen.getByLabelText(/^Username/), { target: { value: " ada " } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Enter control room" }));
    expect(onLogin).toHaveBeenCalledWith("secret", "ada");
  });
});
