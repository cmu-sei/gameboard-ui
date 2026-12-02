// Copyright 2025 Carnegie Mellon University. All Rights Reserved.
// Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.

import { AfterViewInit, Component, HostListener, inject, model, OnDestroy, signal, Signal, viewChild } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { toSignal } from "@angular/core/rxjs-interop";
import { ConsoleComponent, ConsoleComponentConfig, ConsoleConnectionStatus } from "@cmusei/console-forge";
import { interval, map } from 'rxjs';
import { UserActivityListenerComponent } from '../user-activity-listener/user-activity-listener.component';
import { ConsolesService } from '@/api/consoles.service';
import { ConsoleId, ConsoleUserActivityType } from '@/api/consoles.models';
import { UnsubscriberService } from '@/services/unsubscriber.service';
import { AppTitleService } from '@/services/app-title.service';
import { ToastService } from '@/utility/services/toast.service';
import { FriendlyDatesService } from '@/services/friendly-dates.service';
import { CountdownPipe } from '@/core/pipes/countdown.pipe';
import { NowService } from '@/services/now.service';

/** A connection attempt that a newer attempt, or leaving the page, made irrelevant: nothing to tell the player. */
class SupersededConnectionError extends Error { }

type PendingConnection = { started: boolean; settle: (error?: Error) => void };

@Component({
  selector: 'app-console-page',
  imports: [
    ConsoleComponent,
    UserActivityListenerComponent,
    CountdownPipe,
  ],
  providers: [UnsubscriberService],
  templateUrl: './console-page.component.html',
  styleUrl: './console-page.component.scss'
})
export class ConsolePageComponent implements AfterViewInit, OnDestroy {
  // services
  private readonly consolesApi = inject(ConsolesService);
  private readonly friendlyDates = inject(FriendlyDatesService);
  private readonly now = inject(NowService);
  private readonly route = inject(ActivatedRoute);
  private readonly toastService = inject(ToastService);
  private readonly title = inject(AppTitleService);

  // models and component state
  protected consoleConfig = model<ConsoleComponentConfig | undefined>(undefined);
  protected consoleComponent = viewChild(ConsoleComponent);
  private consoleId: Signal<ConsoleId | undefined> = toSignal(this.route.queryParamMap.pipe(map(qps => {
    if (qps.has("challengeId") && qps.has("console")) {
      return { challengeId: qps.get("challengeId") || "", name: qps.get("console") || "" };
    }

    return undefined;
  })));
  private readonly consoleIsConnected = signal<boolean>(false);
  /** The connection attempt waiting to hear from the console whether it connected. */
  private pendingConnection?: PendingConnection;
  private connectAttempt = 0;
  /** How long to wait for the console to report an outcome. On console-forge 0.20 most failures only show up here: the WMKS client can fail without any status event. */
  private readonly connectionTimeoutMs = 30_000;
  protected readonly consoleIsViewOnly = model<boolean>(false);
  protected readonly enableActivityListener = toSignal(this.route.queryParamMap.pipe(map(qps => qps?.get("l") === "true")));

  // NOTE: this query param doesn't solely dictate whether the user can interact with the console - they still have to have logical permission to do that
  // (expressed in the "isViewOnly" property of the response from the API below). This param just forces view-only even if the user _could_
  // interact with this console otherwise (say, if they opened it from the admin observe mode, but it's their own console they're observing.) This forces
  // the user to intentionally interact with a player-facing console in order to start messing with it.
  protected readonly forceViewOnly = toSignal(this.route.queryParamMap.pipe(map(qps => qps?.get("viewOnly") === "true")));

  // we have to wrap the value in an RXJS timer thing to get it to count down correctly (we should maybe reevaluate the countdown pipe)
  private _expiresAtTimestamp?: number;
  protected expiresAt = toSignal(interval(1000).pipe(map(() => {
    if (!this._expiresAtTimestamp) {
      return undefined;
    }

    return this._expiresAtTimestamp - this.now.nowToMsEpoch();
  })));

  async ngAfterViewInit(): Promise<void> {
    try {
      await this.connect(this.consoleId()!);
    }
    catch (err) {
      if (!(err instanceof SupersededConnectionError)) {
        this.toastService.showMessage(`Couldn't connect to **${this.consoleId()?.name}**: ${this.describeError(err)}`);
      }
    }
  }

  ngOnDestroy(): void {
    this.connectAttempt++;
    this.pendingConnection?.settle(new SupersededConnectionError());
  }

  protected async handleConsoleReconnectRequest() {
    try {
      this.toastService.showMessage(`Reconnecting to **${this.consoleId()?.name}**...`);
      await this.connect(this.consoleId()!);
      this.toastService.showMessage(`Reconnected to **${this.consoleId()?.name}**!`);
    }
    catch (err) {
      if (!(err instanceof SupersededConnectionError)) {
        this.toastService.showMessage(`Couldn't reconnect to **${this.consoleId()?.name}**: ${this.describeError(err)}`);
      }
    }
  }

  // console-forge 0.22+ reports a failed connection here; older versions only report it through the status
  protected handleConsoleConnectFailed(error: unknown) {
    this.pendingConnection?.settle(error instanceof Error ? error : new Error(String(error)));
  }

  protected handleConsoleConnectionStatusChanged(status?: ConsoleConnectionStatus) {
    this.consoleIsConnected.update(() => status === "connected");

    const pending = this.pendingConnection;
    if (!pending) {
      return;
    }

    if (status === "connecting") {
      pending.started = true;
    } else if (status === "connected") {
      pending.settle();
    } else if (status === "disconnected" && pending.started) {
      // only once this attempt has reported "connecting": an earlier "disconnected" is the old connection going away,
      // or (console-forge 0.20's WMKS client) the client's initial status before it connects
      pending.settle(new Error("The console disconnected before it finished connecting."));
    }
  }

  protected async handleUserActivity(ev: ConsoleUserActivityType) {
    if (!this.consoleIsViewOnly() && this.consoleId() && this.consoleIsConnected()) {
      const response = await this.consolesApi.logUserActivity(this.consoleId()!, ev);

      if (response.sessionAutoExtended) {
        this._expiresAtTimestamp = response.sessionExpiresAt.toMillis();
        this.toastService.showMessage(`Your session was automatically extended! It now ends at **${this.friendlyDates.toFriendlyDateAndTime(response.sessionExpiresAt)}**. Updating your console...`);
      }
    }
  }

  @HostListener('window:focus', ['$event'])
  protected async onGainedFocus(event: Event): Promise<void> {
    const consoleId = this.consoleId();
    if (!consoleId) {
      return;
    }

    if (this.consoleIsConnected()) {
      await this.consolesApi.setConsoleActiveUser(consoleId);
    }
  }

  private async connect(consoleId: ConsoleId) {
    const attempt = ++this.connectAttempt;
    // the attempt that was waiting on the console is over as soon as a newer one starts
    this.pendingConnection?.settle(new SupersededConnectionError());

    try {
      await this.connectAttemptCore(consoleId, attempt);
      if (attempt !== this.connectAttempt) {
        throw new SupersededConnectionError();
      }
    }
    catch (err) {
      // a failure of an attempt nobody is waiting on any more is not worth reporting
      throw attempt === this.connectAttempt ? err : new SupersededConnectionError();
    }
  }

  private async connectAttemptCore(consoleId: ConsoleId, attempt: number) {
    const consoleData = await this.consolesApi.getConsole(consoleId.challengeId, consoleId.name);
    if (attempt !== this.connectAttempt) {
      throw new SupersededConnectionError();
    }
    const consoleState = consoleData.consoleState;

    this.title.set(`${consoleState.id.name} :: Console${consoleData.isViewOnly ? ' [view only]' : ''}`);
    this.consoleIsViewOnly.update(() => !!this.forceViewOnly() || consoleData.isViewOnly);
    this._expiresAtTimestamp = consoleData.expiresAt?.toMillis();

    this.consoleConfig.update(() => ({
      autoFocusOnConnect: true,
      credentials: {
        accessTicket: consoleState.accessTicket
      },
      url: consoleState.url
    }));

    if (this.consoleComponent()) {
      // ConsoleComponent.connect resolves even when the connection fails (and on console-forge 0.20 before it's
      // even finished), so wait for the console itself to report the outcome
      const pending = this.waitForConnection();
      pending.outcome.catch(() => undefined); // reported by the await below, or by the throw from connect()
      try {
        await this.consoleComponent()!.connect(this.consoleConfig()!);
      }
      catch (err) {
        pending.settle(err instanceof Error ? err : new Error(String(err)));
        throw err;
      }

      await pending.outcome;
      await this.consolesApi.setConsoleActiveUser(consoleId);
    }
  }

  private waitForConnection(): PendingConnection & { outcome: Promise<void> } {
    let settleOutcome!: (error?: Error) => void;
    const outcome = new Promise<void>((resolve, reject) => {
      settleOutcome = error => error ? reject(error) : resolve();
    });
    const timeout = setTimeout(
      () => pending.settle(new Error("Timed out waiting for the console to connect.")),
      this.connectionTimeoutMs
    );
    const pending = {
      started: false,
      outcome,
      settle: (error?: Error) => {
        // only the current attempt's own handle can settle it
        if (this.pendingConnection !== pending) {
          return;
        }

        clearTimeout(timeout);
        this.pendingConnection = undefined;
        settleOutcome(error);
      }
    };

    this.pendingConnection = pending;
    return pending;
  }

  private describeError(err: unknown): string {
    if (err instanceof Error) {
      return err.message;
    }

    // API failures arrive as HttpErrorResponse, which isn't an Error: String() on it gives "[object Object]"
    if (typeof err === "object" && err !== null) {
      const { error, message, status, statusText } = err as { error?: { message?: unknown }; message?: unknown; status?: unknown; statusText?: unknown };
      if (typeof error?.message === "string" && error.message) {
        return error.message;
      }
      if (typeof message === "string" && message) {
        return message;
      }
      if (typeof status === "number") {
        return `${status} ${typeof statusText === "string" ? statusText : ""}`.trim();
      }
    }

    return String(err);
  }
}
