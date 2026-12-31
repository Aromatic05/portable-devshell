import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
    readonly fallbackTitle?: string;
    readonly fallbackContent?: string;
    readonly resetKey?: unknown;
    readonly children: ReactNode;
}

interface State {
    readonly error?: Error;
}

export class RenderErrorBoundary extends Component<Props, State> {
    state: State = {};

    static getDerivedStateFromError(error: Error): State {
        return { error };
    }

    componentDidUpdate(prevProps: Props): void {
        if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
            this.setState({ error: undefined });
        }
    }

    componentDidCatch(_error: Error, _info: ErrorInfo): void {
        // Captured in state for graceful fallback rendering (R40).
    }

    render() {
        if (this.state.error) {
            return (
                <div role="alert" className="harness-error-boundary">
                    <div className="harness-error-boundary-title">
                        {this.props.fallbackTitle ?? "Render error"}
                    </div>
                    <div className="harness-error-boundary-msg">{this.state.error.message}</div>
                    {this.props.fallbackContent && (
                        <pre className="harness-error-boundary-pre">
                            {this.props.fallbackContent}
                        </pre>
                    )}
                </div>
            );
        }
        return this.props.children;
    }
}
