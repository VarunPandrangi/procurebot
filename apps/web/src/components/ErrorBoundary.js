import React from "react";

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    if (process.env.NODE_ENV === 'development') {
      console.error("ErrorBoundary caught:", error, errorInfo);
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          minHeight: "60vh",
          padding: "40px 20px",
          textAlign: "center"
        }}>
          <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="#ff3b30" strokeWidth="1.5" style={{ marginBottom: 20 }}>
            <circle cx="12" cy="12" r="10"/>
            <line x1="15" y1="9" x2="9" y2="15"/>
            <line x1="9" y1="9" x2="15" y2="15"/>
          </svg>
          <h2 style={{ fontSize: 22, fontWeight: 700, marginBottom: 8, color: "var(--color-text-primary, #1d1d1f)" }}>
            Something went wrong
          </h2>
          <p style={{ fontSize: 15, color: "var(--color-text-secondary, #6e6e73)", marginBottom: 24, maxWidth: 400 }}>
            An unexpected error occurred. Please try again or refresh the page.
          </p>
          <button
            onClick={this.handleRetry}
            style={{
              padding: "10px 28px",
              borderRadius: 8,
              fontWeight: 600,
              fontSize: 14,
              background: "var(--color-accent, #0071e3)",
              color: "#fff",
              border: "none",
              cursor: "pointer"
            }}
          >
            Try Again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
