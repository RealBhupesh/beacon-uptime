// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LoginPage } from "../src/client/components/LoginPage";

afterEach(cleanup);

it("asks for a code when the password alone is not enough", async () => {
  const onLogin = vi.fn().mockResolvedValueOnce({ codeRequired: true }).mockRejectedValueOnce(new Error("That code is wrong")).mockResolvedValue(undefined);
  render(<LoginPage onLogin={onLogin} />);
  fireEvent.change(screen.getByLabelText(/^Username/), { target: { value: "ada" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "secret" } });
  fireEvent.click(screen.getByRole("button", { name: "Enter control room" }));
  const code = await screen.findByLabelText("Sign-in code");
  expect(code).toHaveFocus();
  expect(code).toHaveValue("");
  fireEvent.change(code, { target: { value: " 123456 " } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("That code is wrong");
  expect(onLogin).toHaveBeenLastCalledWith("secret", "ada", "123456");
  fireEvent.click(screen.getByRole("button", { name: "Start again" }));
  expect(screen.getByLabelText("Password")).toHaveValue("");
});
