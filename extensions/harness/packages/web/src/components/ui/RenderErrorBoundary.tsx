import { Component, type ErrorInfo, type ReactNode } from "react";
import { t } from "../../lib/i18n.js";
import { Button } from "./Button.js";

export interface RenderErrorBoundaryProps {
    children: ReactNode;
}

interface RenderErrorBoundaryState {
    error?: Error;
}

export class RenderErrorBoundary extends Component<
    RenderErrorBoundaryProps,
    RenderErrorBoundaryState
> {
    state: RenderErrorBoundaryState = {};

    static getDerivedStateFromError(error: Error): RenderErrorBoundaryState {
        return { error };
    }

    componentDidCatch(_error: Error, _info: ErrorInfo): void {
        // Error captured in state for clean user recovery UI.
    }

    private readonly handleReload = (): void => {
        if (typeof window !== "undefined") {
            window.location.reload();
        }
    };

    private readonly handleReset = (): void => {
        this.setState({ error: undefined });
    };

    render(): ReactNode {
        if (this.state.error !== undefined) {
            return (
                <div className="error-boundary-shell" role="alert">
                    <div className="error-boundary-card">
                        <h1 className="error-boundary-title">{t("Something went wrong")}</h1>
                        <p className="error-boundary-message">
                            {this.state.error.message || t("Unexpected rendering error.")}
                        </p>
                        <div className="error-boundary-actions">
                            <Button variant="secondary" size="sm" onClick={this.handleReset}>
                                {t("Try again")}
                            </Button>
                            <Button variant="primary" size="sm" onClick={this.handleReload}>
                                {t("Reload workspace")}
                            </Button>
                        </div>
                    </div>
                </div>
            );
        }
        return this.props.children;
    }
}
