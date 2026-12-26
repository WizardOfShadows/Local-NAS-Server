using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using Local_NAS_Server.Storage;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Hosting;

Console.OutputEncoding = System.Text.Encoding.UTF8;

var launchDirectory = Directory.GetCurrentDirectory();
var builder = WebApplication.CreateBuilder(new WebApplicationOptions
{
    Args = args,
    ContentRootPath = launchDirectory,
    WebRootPath = FindWebRoot(launchDirectory)
});
builder.WebHost.UseUrls("http://0.0.0.0:8080");
builder.WebHost.ConfigureKestrel(options => options.Limits.MaxRequestBodySize = null);
builder.Services.AddSingleton<IHostLifetime, ManualHostLifetime>();
builder.Services.AddSingleton<IFileStorage>(_ =>
    new FileStorageService(Path.Combine(launchDirectory, "Files")));
builder.Services.Configure<HostOptions>(options => options.ShutdownTimeout = TimeSpan.FromMinutes(10));

await using var app = builder.Build();
var storage = app.Services.GetRequiredService<IFileStorage>();
storage.Initialize();

// Lightweight HTTP access log: one structured console line per completed request.
// Placed first so that 4xx/5xx responses are logged as well; the status code is read in finally.
app.Use(async (context, next) =>
{
    var stopwatch = Stopwatch.StartNew();
    try
    {
        await next();
    }
    finally
    {
        stopwatch.Stop();
        RequestLogger.Write(context, stopwatch.ElapsedMilliseconds);
    }
});

app.Use(async (context, next) =>
{
    try
    {
        await next();
    }
    catch (StorageException exception) when (!context.Response.HasStarted)
    {
        context.Response.StatusCode = exception.StatusCode;
        await context.Response.WriteAsJsonAsync(new { error = exception.Message }, context.RequestAborted);
    }
    catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested)
    {
    }
    catch (Exception exception)
    {
        app.Logger.LogError(exception, "Request failed.");
        if (context.Response.HasStarted)
        {
            context.Abort();
            return;
        }

        context.Response.StatusCode = StatusCodes.Status500InternalServerError;
        await context.Response.WriteAsJsonAsync(new { error = "Internal server error." }, context.RequestAborted);
    }
});

app.UseDefaultFiles();
app.UseStaticFiles();

app.MapGet("/favicon.ico", () => Results.NoContent());

app.MapGet("/api/health", () => Results.Ok(new { status = "ok" }));
app.MapGet("/api/stats", (IFileStorage fileStorage) => Results.Ok(fileStorage.GetStats()));
app.MapGet("/api/listing", (HttpContext context, IFileStorage fileStorage) =>
    Results.Ok(fileStorage.GetListing(context.Request.Query["path"].ToString())));

app.MapPost("/api/conflicts", (ConflictRequest request, IFileStorage fileStorage) =>
    Results.Ok(new { paths = fileStorage.FindConflicts(request.Paths ?? []) }));

app.MapPost("/api/verify", async (VerifyRequest request, IFileStorage fileStorage, HttpContext context) =>
    Results.Ok(await fileStorage.VerifyFilesAsync(request.Files ?? [], context.RequestAborted)));

app.MapPut("/api/upload", async (HttpContext context, IFileStorage fileStorage) =>
{
    var bodySizeFeature = context.Features.Get<IHttpMaxRequestBodySizeFeature>();
    if (bodySizeFeature is { IsReadOnly: false })
    {
        bodySizeFeature.MaxRequestBodySize = null;
    }

    var sizeHeader = context.Request.Headers["X-File-Size"].ToString();
    // The client checksum header is optional now; the server always computes SHA-256 while streaming.
    var hashHeader = context.Request.Headers["X-File-Sha256"].ToString();
    if (!long.TryParse(sizeHeader, NumberStyles.None, CultureInfo.InvariantCulture, out var size))
    {
        throw new StorageException(StatusCodes.Status400BadRequest, "A valid file size is missing.");
    }

    var path = context.Request.Query["path"].ToString();
    // overwrite=true allows silent retransmissions of the same file without hitting 409 Conflict.
    var overwrite = bool.TryParse(context.Request.Query["overwrite"], out var overwriteFlag) && overwriteFlag;
    var result = await fileStorage.SaveUploadAsync(
        path, context.Request.Body, size, string.IsNullOrEmpty(hashHeader) ? null : hashHeader, overwrite, context.RequestAborted);
    context.Response.Headers["X-File-Sha256"] = result.Sha256;
    return Results.Ok(result);
});

app.MapPost("/api/folders", (CreateFolderRequest request, IFileStorage fileStorage) =>
{
    fileStorage.CreateFolder(request.ParentPath, request.Name);
    return Results.Ok();
});

app.MapPost("/api/rename", (RenameRequest request, IFileStorage fileStorage) =>
    Results.Ok(new { path = fileStorage.Rename(request.Path, request.NewName) }));

app.MapDelete("/api/item", (HttpContext context, IFileStorage fileStorage) =>
{
    fileStorage.Delete(context.Request.Query["path"].ToString());
    return Results.Ok();
});

app.MapGet("/api/download", (HttpContext context, IFileStorage fileStorage) =>
{
    var path = context.Request.Query["path"].ToString();
    var stream = fileStorage.OpenRead(path);
    return Results.File(stream, "application/octet-stream", GetLeafName(path), enableRangeProcessing: true);
});

app.MapGet("/api/preview", (HttpContext context, IFileStorage fileStorage) =>
{
    var path = context.Request.Query["path"].ToString();
    var contentType = GetImageContentType(path);
    if (contentType is null)
    {
        throw new StorageException(StatusCodes.Status415UnsupportedMediaType, "This file cannot be displayed as an image.");
    }

    return Results.File(fileStorage.OpenRead(path), contentType, enableRangeProcessing: true);
});

app.MapGet("/api/zip", async (HttpContext context, IFileStorage fileStorage) =>
{
    var path = context.Request.Query["path"].ToString();
    var folderName = string.IsNullOrEmpty(path) ? "Files" : GetLeafName(path);
    var downloadName = $"{folderName}.zip";
    var temporaryPath = await fileStorage.CreateTemporaryZipAsync(path, context.RequestAborted);
    try
    {
        var archiveInfo = new FileInfo(temporaryPath);
        context.Response.ContentType = "application/zip";
        context.Response.ContentLength = archiveInfo.Length;
        context.Response.Headers["Content-Disposition"] = new ContentDispositionHeaderValue("attachment")
        {
            FileNameStar = downloadName
        }.ToString();

        await using (var archive = new FileStream(
                         temporaryPath,
                         FileMode.Open,
                         FileAccess.Read,
                         FileShare.Read,
                         128 * 1024,
                         FileOptions.Asynchronous | FileOptions.SequentialScan))
        {
            await archive.CopyToAsync(context.Response.Body, 128 * 1024, context.RequestAborted);
        }
    }
    finally
    {
        fileStorage.DeleteTemporaryZip(temporaryPath);
    }
});

var shutdownRequested = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
var promptInProgress = 0;
Console.CancelKeyPress += (_, eventArgs) =>
{
    eventArgs.Cancel = true;
    if (Interlocked.CompareExchange(ref promptInProgress, 1, 0) != 0)
    {
        return;
    }

    try
    {
        while (!shutdownRequested.Task.IsCompleted)
        {
            Console.Write("Are you sure you want to stop the server? (Y/N): ");
            var answer = Console.ReadLine()?.Trim();
            if (string.Equals(answer, "Y", StringComparison.OrdinalIgnoreCase)
                || string.Equals(answer, "YES", StringComparison.OrdinalIgnoreCase))
            {
                Console.WriteLine("Stopping the server gracefully...");
                shutdownRequested.TrySetResult();
                break;
            }

            if (string.Equals(answer, "N", StringComparison.OrdinalIgnoreCase)
                || string.Equals(answer, "NO", StringComparison.OrdinalIgnoreCase))
            {
                Console.WriteLine("Stop cancelled. The server keeps running.");
                break;
            }

            Console.WriteLine("Invalid input. Enter Y or N.");
        }
    }
    finally
    {
        Volatile.Write(ref promptInProgress, 0);
    }
};

await app.StartAsync();
var lanAddress = GetLanAddress();
Console.WriteLine("Local NAS Server is running over HTTP.");
Console.WriteLine(lanAddress is null
    ? "No network IPv4 address found; check your local network connection."
    : $"From the local network: http://{lanAddress}:8080");
Console.WriteLine("On this PC: http://127.0.0.1:8080");
Console.WriteLine($"Storage folder: {storage.RootPath}");
Console.WriteLine("Press Ctrl+C to stop.");

await shutdownRequested.Task;
await app.StopAsync();

static string? GetLanAddress()
{
    try
    {
        return NetworkInterface.GetAllNetworkInterfaces()
            .Where(network => network.OperationalStatus == OperationalStatus.Up
                              && network.NetworkInterfaceType != NetworkInterfaceType.Loopback)
            .SelectMany(network => network.GetIPProperties().UnicastAddresses)
            .Select(address => address.Address)
            .FirstOrDefault(address => address.AddressFamily == AddressFamily.InterNetwork
                                       && !IPAddress.IsLoopback(address)
                                       && !address.ToString().StartsWith("169.254.", StringComparison.Ordinal))
            ?.ToString();
    }
    catch (NetworkInformationException)
    {
        return null;
    }
}

static string FindWebRoot(string contentRoot)
{
    var candidates = new[]
    {
        Path.Combine(AppContext.BaseDirectory, "wwwroot"),
        Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "wwwroot")),
        Path.Combine(contentRoot, "wwwroot")
    };
    return candidates.FirstOrDefault(Directory.Exists) ?? Path.Combine(contentRoot, "wwwroot");
}

static string GetLeafName(string path)
{
    var segments = path.Replace('\\', '/').Split('/', StringSplitOptions.RemoveEmptyEntries);
    return segments.Length == 0 ? "Files" : segments[^1];
}

static string? GetImageContentType(string path) => Path.GetExtension(path).ToLowerInvariant() switch
{
    ".jpg" or ".jpeg" => "image/jpeg",
    ".png" => "image/png",
    ".webp" => "image/webp",
    ".gif" => "image/gif",
    ".bmp" => "image/bmp",
    ".svg" => "image/svg+xml",
    ".ico" => "image/x-icon",
    _ => null
};

internal sealed class ManualHostLifetime : IHostLifetime
{
    public Task WaitForStartAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}

/// <summary>
/// Writes one colorized console line per HTTP request after the response completes.
/// </summary>
internal static class RequestLogger
{
    // Serializes console writes so lines from parallel requests never interleave.
    private static readonly object SyncRoot = new();

    // Endpoints polled automatically by the UI every few seconds; logged only when something goes wrong.
    private static readonly string[] SilentSuccessEndpoints = ["/api/health", "/api/stats"];

    public static void Write(HttpContext context, long elapsedMilliseconds)
    {
        var statusCode = context.Response.StatusCode;
        if (statusCode < 400 && IsSilentEndpoint(context.Request.Path))
        {
            return;
        }

        var reasonPhrase = GetReasonPhrase(statusCode);
        var target = context.Request.QueryString.HasValue
            ? $"{context.Request.Path}{context.Request.QueryString}"
            : context.Request.Path.ToString();
        var line = $"[{DateTime.Now:HH:mm:ss}] {GetClientAddress(context)} {context.Request.Method} {target} -> {statusCode} {reasonPhrase} ({elapsedMilliseconds} ms)";

        lock (SyncRoot)
        {
            var previousColor = Console.ForegroundColor;
            try
            {
                Console.ForegroundColor = GetStatusColor(statusCode);
                Console.WriteLine(line);
            }
            finally
            {
                Console.ForegroundColor = previousColor;
            }
        }
    }

    private static bool IsSilentEndpoint(PathString path) =>
        SilentSuccessEndpoints.Any(endpoint => string.Equals(path.Value, endpoint, StringComparison.OrdinalIgnoreCase));

    // Standard HTTP reason phrases (ReasonPhrases is not a public API in ASP.NET Core; Kestrel omits
    // reason phrases for HTTP/2+, so the console logger maps them locally).
    private static readonly Dictionary<int, string> ReasonPhraseMap = new()
    {
        [200] = "OK", [201] = "Created", [202] = "Accepted", [204] = "No Content", [206] = "Partial Content",
        [301] = "Moved Permanently", [302] = "Found", [304] = "Not Modified", [307] = "Temporary Redirect", [308] = "Permanent Redirect",
        [400] = "Bad Request", [401] = "Unauthorized", [403] = "Forbidden", [404] = "Not Found",
        [405] = "Method Not Allowed", [406] = "Not Acceptable", [408] = "Request Timeout", [409] = "Conflict",
        [410] = "Gone", [411] = "Length Required", [412] = "Precondition Failed", [413] = "Payload Too Large",
        [414] = "URI Too Long", [415] = "Unsupported Media Type", [416] = "Range Not Satisfiable",
        [422] = "Unprocessable Entity", [429] = "Too Many Requests",
        [500] = "Internal Server Error", [501] = "Not Implemented", [502] = "Bad Gateway",
        [503] = "Service Unavailable", [504] = "Gateway Timeout"
    };

    private static string GetReasonPhrase(int statusCode) =>
        ReasonPhraseMap.TryGetValue(statusCode, out var phrase) ? phrase : $"Status {statusCode}";

    private static string GetClientAddress(HttpContext context)
    {
        var address = context.Connection.RemoteIpAddress;
        if (address is null)
        {
            return "-";
        }

        // Normalize IPv4-mapped IPv6 addresses such as ::ffff:192.168.1.42 to plain IPv4.
        if (address.IsIPv4MappedToIPv6)
        {
            address = address.MapToIPv4();
        }

        return address.ToString();
    }

    private static ConsoleColor GetStatusColor(int statusCode) => statusCode switch
    {
        < 300 => ConsoleColor.Green,
        < 400 => ConsoleColor.Gray,
        < 500 => ConsoleColor.Yellow,
        _ => ConsoleColor.Red
    };
}

public sealed record ConflictRequest(IReadOnlyList<string>? Paths);

public sealed record VerifyRequest(IReadOnlyList<FileVerification>? Files);

public sealed record CreateFolderRequest(string? ParentPath, string Name);

public sealed record RenameRequest(string Path, string NewName);
