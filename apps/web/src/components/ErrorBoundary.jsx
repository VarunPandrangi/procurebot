import React from 'react';

// apps/web/src/components/ErrorBoundary.jsx
//
// Fixed on migration: the original read `process.env.NODE_ENV`, which
// does not exist in a Vite-built browser bundle (there is no `process`
// global) — this threw a ReferenceError the FIRST time any child
// component errored, replacing "something went wrong" with a second,
// worse crash. Vite's equivalent is `import.meta.env.DEV`.
//
// Also moved off inline hex (`stroke="#ff3b30"`, literal `var(--x, #hex)`
// fallbacks) onto plain token references and the shared .notice/.btn
// classes, so this participates in the same theme as everything else.

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    if (import.meta.env.DEV) {
      // eslint-disable-next-line no-console
      console.error('ErrorBoundary caught:', error, errorInfo);
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="responsive-container" style={{ paddingTop: 'var(--spacing-2xl)', textAlign: 'center' }}>
          <div className="notice notice-error" style={{ display: 'inline-flex', textAlign: 'left', maxWidth: 440 }}>
            <div className="notice-body">
              <div className="notice-title">Something went wrong</div>
              An unexpected error occurred. Try again, or refresh the page.
            </div>
          </div>
          <div style={{ marginTop: 'var(--spacing-md)' }}>
            <button type="button" className="btn btn-primary" onClick={this.handleRetry}>
              Try again
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
