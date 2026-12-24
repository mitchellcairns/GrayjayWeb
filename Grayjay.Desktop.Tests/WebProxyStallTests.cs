using System.Net;
using System.Net.Sockets;
using System.Text;
using Grayjay.ClientServer.Proxy;

namespace Grayjay.Desktop.Tests;

/// <summary>[GrayjayWeb] A media server that accepts a connection and then says nothing doesn't leave the player waiting.</summary>
[TestClass]
public class WebProxyStallTests
{
    /// <summary>Serves "hello", except that the first <paramref name="silent"/> connections never get an answer.</summary>
    private static (TcpListener Listener, Func<int> Connections) StartServer(int silent)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        int connections = 0;
        var open = new List<TcpClient>();
        _ = Task.Run(async () =>
        {
            while (true)
            {
                TcpClient client;
                try { client = await listener.AcceptTcpClientAsync(); } catch { return; }
                open.Add(client);
                if (Interlocked.Increment(ref connections) <= silent) continue;
                var stream = client.GetStream();
                await stream.ReadAsync(new byte[4096]);
                await stream.WriteAsync(Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 5\r\n\r\nhello"));
            }
        });
        return (listener, () => connections);
    }

    [DataTestMethod]
    [DataRow(0, 0, 3)]
    [DataRow(1, 3, 8)]
    public async Task SilentServerIsAskedAgain(int silent, int atLeastSeconds, int atMostSeconds)
    {
        var (listener, connections) = StartServer(silent);
        using var proxy = new HttpProxy(new IPEndPoint(IPAddress.Loopback, 0));
        proxy.Start();
        var url = proxy.Add(new HttpProxyRegistryEntry() { Url = $"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/video", SupportedMethods = ["GET"] });
        using var http = new HttpClient();
        var watch = System.Diagnostics.Stopwatch.StartNew();
        Assert.AreEqual("hello", await http.GetStringAsync(url));
        Assert.IsTrue(watch.Elapsed.TotalSeconds >= atLeastSeconds && watch.Elapsed.TotalSeconds < atMostSeconds, watch.Elapsed.ToString());
        Assert.AreEqual(silent + 1, connections());
        listener.Stop();
    }
}
