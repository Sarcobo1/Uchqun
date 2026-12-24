import React from 'react';
import {Text, View} from 'react-native';

interface Props {
  children: React.ReactNode;
  fallback?: React.ReactNode;
}

interface State {
  hasError: boolean;
  error?: Error;
}

/**
 * Catches render errors in child components so a crash in one widget
 * (e.g. WebView / CodeHighlighter in HtmlPreviewBubble) does not blank
 * the whole screen. Shows a small fallback message instead.
 */
export class ErrorBoundary extends React.Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = {hasError: false};
  }

  static getDerivedStateFromError(error: Error): State {
    return {hasError: true, error};
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.warn('ErrorBoundary caught:', error, info?.componentStack);
  }

  render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }
      return (
        <View style={{padding: 12}}>
          <Text style={{color: '#ff6b6b'}}>
            Render error: {this.state.error?.message ?? 'unknown'}
          </Text>
        </View>
      );
    }
    return this.props.children;
  }
}
