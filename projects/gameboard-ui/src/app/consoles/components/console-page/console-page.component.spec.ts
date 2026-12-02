// Copyright 2025 Carnegie Mellon University. All Rights Reserved.
// Released under a MIT (SEI)-style license. See LICENSE.md in the project root for license information.

import { Component, input, output } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { ConsoleComponent, ConsoleComponentConfig, ConsoleConnectionStatus } from '@cmusei/console-forge';
import { of } from 'rxjs';
import { ConsolesService } from '@/api/consoles.service';
import { GetConsoleResponse } from '@/api/consoles.models';
import { AppTitleService } from '@/services/app-title.service';
import { FriendlyDatesService } from '@/services/friendly-dates.service';
import { NowService } from '@/services/now.service';
import { HttpErrorResponse } from '@angular/common/http';
import { ToastService } from '@/utility/services/toast.service';
import { ConsolePageComponent } from './console-page.component';

type ConnectBehavior = (stub: StubConsoleComponent) => Promise<void>;

@Component({
  selector: 'cf-console',
  template: '',
  // the page queries for ConsoleComponent, so answer that query with this stub
  providers: [{ provide: ConsoleComponent, useExisting: StubConsoleComponent }]
})
class StubConsoleComponent {
  autoConnect = input(true);
  config = input<ConsoleComponentConfig>();
  isViewOnly = input(false);

  connectFailed = output<Error>();
  connectionStatusChanged = output<ConsoleConnectionStatus | undefined>();
  reconnectRequest = output<ConsoleComponentConfig>();

  behaviors: ConnectBehavior[] = [];

  connect(): Promise<void> {
    const behavior = this.behaviors.shift() || connectsSuccessfully;
    return behavior(this);
  }
}

const nextTask = () => new Promise<void>(resolve => setTimeout(resolve));

// console-forge 0.22+: connect() waits for the client and reports a failure through connectFailed
const connectsSuccessfully: ConnectBehavior = async stub => {
  stub.connectionStatusChanged.emit("connecting");
  await nextTask();
  stub.connectionStatusChanged.emit("connected");
};

const failsWithConnectFailed: ConnectBehavior = async stub => {
  stub.connectionStatusChanged.emit("connecting");
  await nextTask();
  // connect() emits connectFailed itself, ahead of the status change (which console-forge emits from an effect)
  stub.connectFailed.emit(new Error("The WMKS console disconnected before the connection completed."));
  stub.connectionStatusChanged.emit("disconnected");
};

// console-forge 0.20.x: connect() returns before the client finishes, and the only sign of failure is the status
const failsAfterReturning: ConnectBehavior = async stub => {
  setTimeout(() => {
    stub.connectionStatusChanged.emit("connecting");
    setTimeout(() => stub.connectionStatusChanged.emit("disconnected"));
  });
};

// console-forge 0.20's WMKS client never reports "connecting", reports "disconnected" first, and can fail without any event
const connectsAfterInitialDisconnect: ConnectBehavior = async stub => {
  setTimeout(() => {
    stub.connectionStatusChanged.emit("disconnected");
    setTimeout(() => stub.connectionStatusChanged.emit("connected"));
  });
};
const failsSilently: ConnectBehavior = async () => undefined;

describe('ConsolePageComponent', () => {
  let fixture: ComponentFixture<ConsolePageComponent>;
  let page: ConsolePageComponent;
  let stub: StubConsoleComponent;
  let toasts: string[];
  let setActiveUser: jasmine.Spy;

  const consoleResponse: GetConsoleResponse = {
    consoleState: {
      id: { challengeId: "challenge-1", name: "kali" },
      accessTicket: "ticket",
      url: "wss://example.test/ticket",
    } as GetConsoleResponse["consoleState"],
    expiresAt: null,
    isViewOnly: false,
  };

  beforeEach(async () => {
    toasts = [];
    setActiveUser = jasmine.createSpy("setConsoleActiveUser").and.resolveTo();

    await TestBed.configureTestingModule({
      imports: [ConsolePageComponent],
      providers: [
        { provide: ActivatedRoute, useValue: { queryParamMap: of(convertToParamMap({ challengeId: "challenge-1", console: "kali" })) } },
        {
          provide: ConsolesService, useValue: {
            getConsole: () => Promise.resolve(consoleResponse),
            setConsoleActiveUser: setActiveUser,
            logUserActivity: () => Promise.resolve({}),
          }
        },
        { provide: ToastService, useValue: { showMessage: (text: string) => toasts.push(text) } },
        { provide: AppTitleService, useValue: { set: () => undefined } },
        { provide: FriendlyDatesService, useValue: { toFriendlyDateAndTime: () => "" } },
        { provide: NowService, useValue: { nowToMsEpoch: () => Date.now() } },
      ]
    })
      .overrideComponent(ConsolePageComponent, {
        remove: { imports: [ConsoleComponent] },
        add: { imports: [StubConsoleComponent] }
      })
      .compileComponents();

    fixture = TestBed.createComponent(ConsolePageComponent);
    page = fixture.componentInstance;
    fixture.detectChanges();
    stub = fixture.debugElement.children
      .map(el => el.query(debugEl => debugEl.componentInstance instanceof StubConsoleComponent))
      .find(Boolean)!.componentInstance;

    // let the initial connection from ngAfterViewInit finish (whenStable never settles: the page runs a countdown interval)
    for (let task = 0; task < 5; task++) await nextTask();
    toasts.length = 0;
    setActiveUser.calls.reset();
  });

  afterEach(() => fixture?.destroy());

  const reconnect = () => (page as unknown as { handleConsoleReconnectRequest(): Promise<void> }).handleConsoleReconnectRequest();
  const reconnectedToast = () => toasts.find(toast => toast.startsWith("Reconnected"));

  it('announces a reconnection that succeeded', async () => {
    stub.behaviors.push(connectsSuccessfully);

    await reconnect();

    expect(reconnectedToast()).toBeDefined();
    expect(setActiveUser).toHaveBeenCalledTimes(1);
  });

  it('reports a failed reconnection instead of announcing success', async () => {
    stub.behaviors.push(failsWithConnectFailed);

    await reconnect();

    expect(reconnectedToast()).toBeUndefined();
    expect(toasts.some(toast => toast.includes("WMKS console disconnected"))).toBeTrue();
    expect(setActiveUser).not.toHaveBeenCalled();
  });

  it('waits for the console to connect before announcing success', async () => {
    stub.behaviors.push(failsAfterReturning);

    await reconnect();

    expect(reconnectedToast()).toBeUndefined();
    expect(toasts.some(toast => toast.toLowerCase().includes("couldn't reconnect"))).toBeTrue();
  });

  it("treats the WMKS client's initial disconnected status as not a failure", async () => {
    stub.behaviors.push(connectsAfterInitialDisconnect);

    await reconnect();

    expect(reconnectedToast()).toBeDefined();
    expect(toasts.some(toast => toast.toLowerCase().includes("couldn't"))).toBeFalse();
    expect(setActiveUser).toHaveBeenCalledTimes(1);
  });

  it('gives up when the console reports nothing', async () => {
    (page as unknown as { connectionTimeoutMs: number }).connectionTimeoutMs = 20;
    stub.behaviors.push(failsSilently);

    await reconnect();

    expect(reconnectedToast()).toBeUndefined();
    expect(toasts.some(toast => toast.includes("Timed out waiting for the console to connect"))).toBeTrue();
    expect(setActiveUser).not.toHaveBeenCalled();
  });

  it('says nothing about an attempt a newer one replaced', async () => {
    await Promise.all([reconnect(), reconnect()]);

    expect(toasts.filter(toast => toast.startsWith("Reconnected"))).toHaveSize(1);
    expect(toasts.some(toast => toast.toLowerCase().includes("couldn't"))).toBeFalse();
    expect(setActiveUser).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the page is destroyed mid-connection', async () => {
    stub.behaviors.push(failsSilently);

    const pending = reconnect();
    await nextTask();
    fixture.destroy();
    await pending;

    expect(toasts.some(toast => toast.toLowerCase().includes("couldn't"))).toBeFalse();
  });

  it('says nothing about an attempt a newer one replaced while it waited for the console', async () => {
    (page as unknown as { connectionTimeoutMs: number }).connectionTimeoutMs = 1000;
    stub.behaviors.push(failsSilently, connectsSuccessfully);

    const first = reconnect();
    for (let task = 0; task < 3; task++) await nextTask();
    await Promise.all([first, reconnect()]);

    expect(toasts.filter(toast => toast.startsWith("Reconnected"))).toHaveSize(1);
    expect(toasts.some(toast => toast.toLowerCase().includes("couldn't"))).toBeFalse();
    expect(setActiveUser).toHaveBeenCalledTimes(1);
  });

  it("shows the API's message when the console request fails, not [object Object]", async () => {
    (TestBed.inject(ConsolesService) as unknown as { getConsole: () => Promise<unknown> }).getConsole =
      () => Promise.reject(new HttpErrorResponse({ status: 404, statusText: "Not Found", error: { message: "No such challenge." } }));

    await reconnect();

    expect(toasts.some(toast => toast.includes("No such challenge."))).toBeTrue();
    expect(toasts.some(toast => toast.includes("[object Object]"))).toBeFalse();
  });

  it('falls back to the status when the API gives no message', async () => {
    (TestBed.inject(ConsolesService) as unknown as { getConsole: () => Promise<unknown> }).getConsole =
      () => Promise.reject(new HttpErrorResponse({ status: 500, statusText: "Server Error" }));

    await reconnect();

    expect(toasts.some(toast => toast.includes("500 Server Error") || toast.includes("Http failure response"))).toBeTrue();
    expect(toasts.some(toast => toast.includes("[object Object]"))).toBeFalse();
  });

  it('says nothing about a failed ticket request the player has moved on from', async () => {
    let rejectRequest!: (reason: Error) => void;
    (TestBed.inject(ConsolesService) as unknown as { getConsole: () => Promise<unknown> }).getConsole =
      () => new Promise((_, reject) => rejectRequest = reject);

    const pending = reconnect();
    fixture.destroy();
    rejectRequest(new Error("ticket request failed"));
    await pending;

    expect(toasts.some(toast => toast.toLowerCase().includes("couldn't"))).toBeFalse();
  });

  it('does not announce a reconnection that a newer attempt replaced while it registered the player', async () => {
    let releaseActiveUser!: () => void;
    setActiveUser.and.returnValue(new Promise<void>(resolve => releaseActiveUser = resolve));

    const first = reconnect();
    for (let task = 0; task < 3; task++) await nextTask();
    expect(setActiveUser).toHaveBeenCalledTimes(1); // the first attempt is waiting on the player registration
    const second = reconnect();
    releaseActiveUser();
    await Promise.all([first, second]);

    expect(toasts.filter(toast => toast.startsWith("Reconnected"))).toHaveSize(1);
  });
});
