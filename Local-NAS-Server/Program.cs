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
        await context.Response.WriteAsJsonAsync(new { error = "Внутренняя ошибка сервера." }, context.RequestAborted);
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
    var hashHeader = context.Request.Headers["X-File-Sha256"].ToString();
    if (!long.TryParse(sizeHeader, NumberStyles.None, CultureInfo.InvariantCulture, out var size))
    {
        throw new StorageException(StatusCodes.Status400BadRequest, "Не указан корректный размер файла.");
    }

    var path = context.Request.Query["path"].ToString();
    var result = await fileStorage.SaveUploadAsync(path, context.Request.Body, size, hashHeader, context.RequestAborted);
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
        throw new StorageException(StatusCodes.Status415UnsupportedMediaType, "Этот файл нельзя показать как изображение.");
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
            Console.Write("Вы точно хотите остановить сервер? (Y/N): ");
            var answer = Console.ReadLine()?.Trim();
            if (string.Equals(answer, "Y", StringComparison.OrdinalIgnoreCase)
                || string.Equals(answer, "YES", StringComparison.OrdinalIgnoreCase))
            {
                Console.WriteLine("Сервер корректно останавливается...");
                shutdownRequested.TrySetResult();
                break;
            }

            if (string.Equals(answer, "N", StringComparison.OrdinalIgnoreCase)
                || string.Equals(answer, "NO", StringComparison.OrdinalIgnoreCase))
            {
                Console.WriteLine("Остановка отменена. Сервер продолжает работу.");
                break;
            }

            Console.WriteLine("Неверный ввод. Введите Y или N.");
        }
    }
    finally
    {
        Volatile.Write(ref promptInProgress, 0);
    }
};

await app.StartAsync();
var lanAddress = GetLanAddress();
Console.WriteLine("Локальный NAS-сервер запущен по HTTP.");
Console.WriteLine(lanAddress is null
    ? "Сетевой IPv4-адрес не найден; проверьте подключение к локальной сети."
    : $"Подключение из локальной сети: http://{lanAddress}:8080");
Console.WriteLine("На этом ПК: http://127.0.0.1:8080");
Console.WriteLine($"Папка хранилища: {storage.RootPath}");
Console.WriteLine("Для остановки нажмите Ctrl+C.");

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

public sealed record ConflictRequest(IReadOnlyList<string>? Paths);

public sealed record VerifyRequest(IReadOnlyList<FileVerification>? Files);

public sealed record CreateFolderRequest(string? ParentPath, string Name);

public sealed record RenameRequest(string Path, string NewName);
