import { Component, type ErrorInfo, type ReactNode } from "react";

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Beacon UI crashed", error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="page-message" role="alert">
        <h1>This view stopped working.</h1>
        <p>Monitoring is unaffected. Reloading usually fixes it, for example after a new version was deployed.</p>
        <button className="button button-primary" onClick={() => window.location.reload()}>Reload</button>
      </div>
    );
  }
}
