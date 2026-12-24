using Grayjay.ClientServer.Controllers;
using Grayjay.Engine.Models.Detail;

namespace Grayjay.Desktop.Tests;

/// <summary>[GrayjayWeb] Refreshing while a video still loads joins that load instead of starting another next to it.</summary>
[TestClass]
public class WebSharedFetchTests
{
    private const string Url = "https://test/video";

    [TestMethod]
    public async Task RepeatedLoadSharesTheRunningFetch()
    {
        var state = new DetailsController.DetailsState();
        using var started = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        int fetches = 0;
        IPlatformContentDetails Fetch(string url)
        {
            Interlocked.Increment(ref fetches);
            started.Set();
            release.Wait(TimeSpan.FromSeconds(10));
            return new PlatformVideoDetails { Url = url };
        }

        var first = Task.Run(() => state.FetchDetails(Url, Fetch));
        Assert.IsTrue(started.Wait(TimeSpan.FromSeconds(10)));
        var second = Task.Run(() => state.FetchDetails(Url, Fetch));
        Assert.AreNotSame(second, await Task.WhenAny(second, Task.Delay(300)));
        release.Set();
        Assert.AreSame(await first, await second);
        Assert.AreEqual(1, fetches);

        // Another video doesn't wait for this one.
        Assert.AreEqual(Url + "2", state.FetchDetails(Url + "2", u => new PlatformVideoDetails { Url = u }).Url);
    }

    [TestMethod]
    public void FinishedFetchIsNotReused()
    {
        var state = new DetailsController.DetailsState();
        var a = state.FetchDetails(Url, u => new PlatformVideoDetails { Url = u });
        var b = state.FetchDetails(Url, u => new PlatformVideoDetails { Url = u });
        Assert.AreNotSame(a, b);
    }

    [TestMethod]
    public async Task FailureReachesEveryoneWaitingAndIsThenForgotten()
    {
        var state = new DetailsController.DetailsState();
        using var started = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        var first = Task.Run(() => state.FetchDetails(Url, _ =>
        {
            started.Set();
            release.Wait(TimeSpan.FromSeconds(10));
            throw new InvalidOperationException("no");
        }));
        Assert.IsTrue(started.Wait(TimeSpan.FromSeconds(10)));
        var second = Task.Run(() => state.FetchDetails(Url, _ => throw new InvalidOperationException("no")));
        release.Set();
        await Assert.ThrowsExceptionAsync<InvalidOperationException>(() => first);
        await Assert.ThrowsExceptionAsync<InvalidOperationException>(() => second);
        Assert.AreEqual(Url, state.FetchDetails(Url, u => new PlatformVideoDetails { Url = u }).Url);
    }
}
