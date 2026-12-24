using System.Net.WebSockets;
using Grayjay.ClientServer.WebSockets;
using Grayjay.Desktop.POC.Port.States;
using Grayjay.Engine.Models.Feed;
using Grayjay.Engine.Pagers;

namespace Grayjay.Desktop.Tests;

/// <summary>[GrayjayWeb] Pulling down on a feed shows the new videos the first time.</summary>
[TestClass]
public class WebFeedRefreshTests
{
    private class FakeSocket(bool stuck) : WebSocket
    {
        public readonly TaskCompletionSource Sent = new();
        public override async Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType messageType, bool endOfMessage, CancellationToken cancellationToken)
        {
            if (stuck) await Task.Delay(Timeout.Infinite, cancellationToken);
            Sent.TrySetResult();
        }
        public override WebSocketState State => WebSocketState.Open;
        public override WebSocketCloseStatus? CloseStatus => null;
        public override string? CloseStatusDescription => null;
        public override string? SubProtocol => null;
        public override void Abort() { }
        public override void Dispose() { }
        public override Task CloseAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken) => Task.CompletedTask;
        public override Task CloseOutputAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken) => Task.CompletedTask;
        public override Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken cancellationToken) => throw new NotSupportedException();
    }

    [TestMethod]
    public async Task SleepingClientDoesNotHoldUpTheOthers()
    {
        var endpoint = new WebSocketEndpoint("/ws");
        var asleep = new WebSocketClient(new FakeSocket(true));
        var socket = new FakeSocket(false);
        var awake = new WebSocketClient(socket);
        endpoint._clients[asleep.ID] = asleep;
        endpoint._clients[awake.ID] = awake;
        var broadcast = endpoint.Broadcast("x", "PagerUpdated", "1");
        await socket.Sent.Task.WaitAsync(TimeSpan.FromSeconds(2));
        await broadcast.WaitAsync(TimeSpan.FromSeconds(15));
        CollectionAssert.AreEqual(new[] { awake.ID }, endpoint._clients.Keys.ToArray());
    }

    [TestMethod]
    public void FeedKnowsWhenItIsOld()
    {
        var feed = new StateSubscriptions.ChannelFeed();
        feed.SetFeedException(new Exception("nobody is waiting"));
        Assert.IsFalse(feed.IsOlderThan(60)); // nothing loaded yet: the first load fetches anyway
        feed.SetFeed(new EmptyPager<PlatformContent>());
        Assert.IsFalse(feed.IsOlderThan(60));
        feed.LastUpdate = DateTime.Now.AddMinutes(-2);
        Assert.IsTrue(feed.IsOlderThan(60));
        Assert.IsFalse(feed.IsOlderThan(0));
    }
}
