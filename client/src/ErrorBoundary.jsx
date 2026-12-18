import { Component } from 'react';

// Shows any render error on screen instead of leaving the popup blank.
export default class ErrorBoundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error(error, info); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ padding: 16, color: '#f08f8f', fontFamily: 'monospace', whiteSpace: 'pre-wrap' }}>
        <b>Something broke while drawing the popup:</b>
        {'\n\n'}{String(this.state.error?.stack || this.state.error)}
        {'\n\n'}Press F12 for details, or Ctrl/Cmd+R to reload.
      </div>
    );
  }
}
