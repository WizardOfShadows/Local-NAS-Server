using System.Buffers;
using System.Collections.Concurrent;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Local_NAS_Server.Storage;

public interface IFileStorage
{
    string RootPath { get; }
    void Initialize();
    StorageStats GetStats();
    StorageListing GetListing(string? relativePath);
    IReadOnlyList<string> FindConflicts(IEnumerable<string> relativePaths);
    Task<IReadOnlyList<VerificationResult>> VerifyFilesAsync(IEnumerable<FileVerification> files, CancellationToken cancellationToken);
    Task<UploadResult> SaveUploadAsync(string targetPath, Stream input, long expectedSize, string? expectedSha256, bool overwrite, CancellationToken cancellationToken);
    Task<ChunkedUploadInitResult> InitChunkedUploadAsync(string targetPath, long size, int chunkSize, bool overwrite, CancellationToken cancellationToken);
    Task<ChunkPartResult> WriteChunkAsync(string uploadId, int index, Stream input, long? declaredLength, CancellationToken cancellationToken);
    Task<UploadResult> CompleteChunkedUploadAsync(string uploadId, CancellationToken cancellationToken);
    bool CancelChunkedUpload(string uploadId);
    void CleanupExpiredSessions();
    void CreateFolder(string? parentPath, string name);
    string Rename(string relativePath, string newName);
    void Delete(string relativePath);
    FileStream OpenRead(string relativePath);
    Task<string> CreateTemporaryZipAsync(string relativePath, CancellationToken cancellationToken);
    void DeleteTemporaryZip(string path);
}

public sealed record StorageStats(long TotalBytes, long FileCount);

public sealed record StorageItem(string Name, string Path, bool IsDirectory, long Size, long FileCount);

public sealed record StorageListing(string Path, StorageStats Stats, IReadOnlyList<StorageItem> Items);

public sealed record FileVerification(string Path, long Size, string Sha256);

public sealed record VerificationResult(string Path, bool Matches);

public sealed record UploadResult(long Size, string Sha256);

public sealed record ChunkedUploadInitResult(string UploadId, int ChunkSize, int ChunkCount);

public sealed record ChunkPartResult(int Index, long Received);

public sealed class StorageException(int statusCode, string message) : Exception(message)
{
    public int StatusCode { get; } = statusCode;
}

public sealed class ChunkedUploadIncompleteException(IReadOnlyList<int> missing)
    : Exception($"Missing {missing.Count} chunk(s).")
{
    public IReadOnlyList<int> Missing { get; } = missing;
}

public sealed class FileStorageService : IFileStorage
{
    private const int CopyBufferSize = 256 * 1024;
    private const int MinChunkSize = 256 * 1024;
    private const int MaxChunkSize = 32 * 1024 * 1024;
    private const long FreeSpaceMarginBytes = 64L * 1024 * 1024;
    private const int MaxVerifyBatchSize = 200;
    private const int MaxActiveChunkedSessions = 16;
    private const int StatsCacheTtlMilliseconds = 4000;
    private static readonly TimeSpan ChunkSessionTimeout = TimeSpan.FromMinutes(30);
    private static readonly StringComparison PathComparison = OperatingSystem.IsWindows()
        ? StringComparison.OrdinalIgnoreCase
        : StringComparison.Ordinal;
    private static readonly HashSet<string> ReservedWindowsNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
    };

    private readonly string _root;
    private readonly string _rootPrefix;
    private readonly ConcurrentDictionary<string, ChunkedUploadSession> _chunkedSessions = new(StringComparer.Ordinal);
    private readonly object _sessionLimitSync = new();
    private readonly object _statsCacheSync = new();
    private StorageStats? _cachedStats;
    private long _cachedStatsTicks;
    private long _statsCacheVersion;
    private long _lastSessionCleanupTicks;

    public FileStorageService(string rootPath)
    {
        _root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootPath));
        _rootPrefix = _root + Path.DirectorySeparatorChar;
    }

    public string RootPath => _root;

    public void Initialize()
    {
        Directory.CreateDirectory(_root);

        var pending = new Stack<string>();
        pending.Push(_root);
        while (pending.Count > 0)
        {
            var directory = pending.Pop();
            foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
            {
                var name = Path.GetFileName(entry);
                var attributes = GetAttributes(entry);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    continue;
                }

                if ((attributes & FileAttributes.Directory) != 0)
                {
                    pending.Push(entry);
                }
                else if (IsTemporaryName(name))
                {
                    File.Delete(entry);
                }
            }
        }
    }

    public StorageStats GetStats()
    {
        long version;
        lock (_statsCacheSync)
        {
            if (_cachedStats is not null
                && Environment.TickCount64 - _cachedStatsTicks <= StatsCacheTtlMilliseconds)
            {
                return _cachedStats;
            }

            version = _statsCacheVersion;
        }

        var stats = CalculateStats(_root);
        lock (_statsCacheSync)
        {
            if (version == _statsCacheVersion)
            {
                _cachedStats = stats;
                _cachedStatsTicks = Environment.TickCount64;
            }
        }

        return stats;
    }

    private void InvalidateStatsCache()
    {
        lock (_statsCacheSync)
        {
            _statsCacheVersion++;
            _cachedStats = null;
            _cachedStatsTicks = 0;
        }
    }

    public StorageListing GetListing(string? relativePath)
    {
        var normalized = NormalizeRelativePath(relativePath);
        var directory = ResolvePath(normalized);
        if (!Directory.Exists(directory))
        {
            throw new StorageException(StatusCodes.Status404NotFound, "Folder not found.");
        }

        var items = new List<StorageItem>();
        long totalBytes = 0;
        long fileCount = 0;
        foreach (var entry in new DirectoryInfo(directory).EnumerateFileSystemInfos())
        {
            var name = entry.Name;
            if (IsHiddenName(name))
            {
                continue;
            }

            var attributes = entry.Attributes;
            if ((attributes & FileAttributes.ReparsePoint) != 0)
            {
                continue;
            }

            var childPath = CombineRelative(normalized, name);
            var clientPath = ToClientPath(childPath);
            if (entry is DirectoryInfo)
            {
                var stats = CalculateStats(entry.FullName);
                totalBytes += stats.TotalBytes;
                fileCount += stats.FileCount;
                items.Add(new StorageItem(name, clientPath, true, stats.TotalBytes, stats.FileCount));
            }
            else if (entry is FileInfo info)
            {
                totalBytes += info.Length;
                fileCount++;
                items.Add(new StorageItem(name, clientPath, false, info.Length, 0));
            }
        }

        items.Sort((left, right) =>
        {
            var typeOrder = right.IsDirectory.CompareTo(left.IsDirectory);
            return typeOrder != 0 ? typeOrder : StringComparer.OrdinalIgnoreCase.Compare(left.Name, right.Name);
        });

        return new StorageListing(ToClientPath(normalized), new StorageStats(totalBytes, fileCount), items);
    }

    public IReadOnlyList<string> FindConflicts(IEnumerable<string> relativePaths)
    {
        var conflicts = new List<string>();
        foreach (var path in relativePaths)
        {
            var normalized = NormalizeRelativePath(path);
            if (normalized.Length == 0)
            {
                throw new StorageException(StatusCodes.Status400BadRequest, "File path cannot be empty.");
            }

            var fullPath = ResolvePath(normalized);
            if (File.Exists(fullPath) || Directory.Exists(fullPath))
            {
                conflicts.Add(ToClientPath(normalized));
            }
        }

        return conflicts;
    }

    public async Task<IReadOnlyList<VerificationResult>> VerifyFilesAsync(
        IEnumerable<FileVerification> files,
        CancellationToken cancellationToken)
    {
        var fileList = files as IList<FileVerification> ?? files.ToList();
        if (fileList.Count > MaxVerifyBatchSize)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "Too many files in a single verification request.");
        }

        var results = new List<VerificationResult>();
        foreach (var file in fileList)
        {
            var normalized = NormalizeRelativePath(file.Path);
            var fullPath = ResolvePath(normalized);
            var matches = false;
            if (file.Size >= 0 && IsValidSha256(file.Sha256) && File.Exists(fullPath))
            {
                var info = new FileInfo(fullPath);
                if (info.Length == file.Size)
                {
                    var expectedHash = Convert.FromHexString(file.Sha256);
                    var actualHash = await HashFileAsync(fullPath, cancellationToken);
                    matches = CryptographicOperations.FixedTimeEquals(expectedHash, actualHash);
                }
            }

            results.Add(new VerificationResult(ToClientPath(normalized), matches));
        }

        return results;
    }

    public async Task<UploadResult> SaveUploadAsync(
        string targetPath,
        Stream input,
        long expectedSize,
        string? expectedSha256,
        bool overwrite,
        CancellationToken cancellationToken)
    {
        if (expectedSize < 0)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "Invalid file size.");
        }

        // The client checksum is optional; it is only validated when the caller actually sends one.
        if (!string.IsNullOrEmpty(expectedSha256) && !IsValidSha256(expectedSha256))
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "Invalid file checksum.");
        }

        var normalized = NormalizeRelativePath(targetPath);
        if (normalized.Length == 0)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "File path cannot be empty.");
        }

        var destination = ResolvePath(normalized);
        var destinationDirectory = Path.GetDirectoryName(destination) ?? _root;
        var relativeDirectory = Path.GetDirectoryName(normalized) ?? string.Empty;
        EnsureDirectoryChain(relativeDirectory);
        destination = ResolvePath(normalized);

        if (Directory.Exists(destination))
        {
            throw new StorageException(StatusCodes.Status409Conflict, "A folder already exists at this path.");
        }

        if (!overwrite && File.Exists(destination))
        {
            throw new StorageException(StatusCodes.Status409Conflict, "A file with this name already exists.");
        }

        var temporaryPath = Path.Combine(destinationDirectory, $".upload-{Guid.NewGuid():N}.tmp");
        var buffer = ArrayPool<byte>.Shared.Rent(CopyBufferSize);
        long received = 0;
        string actualSha256;

        try
        {
            // SHA-256 of the actually received bytes is computed on the fly during streaming,
            // without re-reading the file from disk afterwards.
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            await using (var output = new FileStream(
                             temporaryPath,
                             FileMode.CreateNew,
                             FileAccess.Write,
                             FileShare.None,
                             CopyBufferSize,
                             FileOptions.Asynchronous | FileOptions.SequentialScan))
            {
                while (true)
                {
                    var read = await input.ReadAsync(buffer.AsMemory(0, buffer.Length), cancellationToken);
                    if (read == 0)
                    {
                        break;
                    }

                    received += read;
                    if (received > expectedSize)
                    {
                        throw new StorageException(StatusCodes.Status413PayloadTooLarge, "The received file size exceeds the expected one.");
                    }

                    hash.AppendData(buffer, 0, read);
                    await output.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
                }

                await output.FlushAsync(cancellationToken);
            }

            if (received != expectedSize)
            {
                throw new StorageException(StatusCodes.Status422UnprocessableEntity, "File size does not match the original.");
            }

            var actualHash = hash.GetHashAndReset();

            // Backward compatibility: when the client sent its expected checksum, compare it here too.
            if (!string.IsNullOrEmpty(expectedSha256))
            {
                var expectedHash = Convert.FromHexString(expectedSha256);
                if (!CryptographicOperations.FixedTimeEquals(expectedHash, actualHash))
                {
                    throw new StorageException(StatusCodes.Status422UnprocessableEntity, "File checksum does not match.");
                }
            }

            actualSha256 = Convert.ToHexString(actualHash).ToLowerInvariant();
            destination = ResolvePath(normalized);
            if (Directory.Exists(destination))
            {
                throw new StorageException(StatusCodes.Status409Conflict, "A folder already exists at this path.");
            }

            File.Move(temporaryPath, destination, true);
            InvalidateStatsCache();
            return new UploadResult(received, actualSha256);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
            TryDeleteFile(temporaryPath);
        }
    }

    public Task<ChunkedUploadInitResult> InitChunkedUploadAsync(
        string targetPath,
        long size,
        int chunkSize,
        bool overwrite,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (size < 0)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "Invalid file size.");
        }

        if (chunkSize < MinChunkSize || chunkSize > MaxChunkSize)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "Invalid chunk size.");
        }

        var normalized = NormalizeRelativePath(targetPath);
        if (normalized.Length == 0)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "File path cannot be empty.");
        }

        RemoveExpiredSessions();
        lock (_sessionLimitSync)
        {
            if (_chunkedSessions.Count >= MaxActiveChunkedSessions)
            {
                throw new StorageException(StatusCodes.Status429TooManyRequests, "Too many active upload sessions.");
            }
        }

        var destination = ResolvePath(normalized);
        var relativeDirectory = Path.GetDirectoryName(normalized) ?? string.Empty;
        EnsureDirectoryChain(relativeDirectory);
        destination = ResolvePath(normalized);
        if (Directory.Exists(destination))
        {
            throw new StorageException(StatusCodes.Status409Conflict, "A folder already exists at this path.");
        }

        if (!overwrite && File.Exists(destination))
        {
            throw new StorageException(StatusCodes.Status409Conflict, "A file with this name already exists.");
        }

        EnsureSufficientFreeSpace(
            AddMargin(size),
            "Not enough free disk space to start the upload.");

        var destinationDirectory = Path.GetDirectoryName(destination) ?? _root;
        var uploadId = Guid.NewGuid().ToString("N");
        var temporaryPath = Path.Combine(destinationDirectory, $".chunked-{uploadId}.tmp");
        FileStream? stream = null;
        try
        {
            // One shared handle receives every parallel chunk through RandomAccess at its exact offset.
            stream = new FileStream(
                temporaryPath,
                FileMode.CreateNew,
                FileAccess.ReadWrite,
                FileShare.ReadWrite | FileShare.Delete,
                CopyBufferSize,
                FileOptions.Asynchronous | FileOptions.RandomAccess);
            if (size > 0)
            {
                stream.SetLength(size);
            }
        }
        catch
        {
            stream?.Dispose();
            TryDeleteFile(temporaryPath);
            throw;
        }

        var chunkCount = size == 0 ? 0 : checked((int)((size + chunkSize - 1) / chunkSize));
        var session = new ChunkedUploadSession(
            uploadId,
            normalized,
            temporaryPath,
            size,
            chunkSize,
            chunkCount,
            overwrite,
            stream);
        lock (_sessionLimitSync)
        {
            if (_chunkedSessions.Count >= MaxActiveChunkedSessions)
            {
                session.DisposeAndDelete();
                throw new StorageException(StatusCodes.Status429TooManyRequests, "Too many active upload sessions.");
            }

            _chunkedSessions[uploadId] = session;
        }

        return Task.FromResult(new ChunkedUploadInitResult(uploadId, chunkSize, chunkCount));
    }

    public async Task<ChunkPartResult> WriteChunkAsync(
        string uploadId,
        int index,
        Stream input,
        long? declaredLength,
        CancellationToken cancellationToken)
    {
        RemoveExpiredSessionsIfDue();
        if (!_chunkedSessions.TryGetValue(uploadId, out var session))
        {
            throw new StorageException(StatusCodes.Status404NotFound, "Upload session not found or expired.");
        }

        if (index < 0 || index >= session.ChunkCount)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "Chunk index is out of range.");
        }

        var expectedLength = session.GetChunkLength(index);
        // Reject mismatched bodies from the Content-Length header before touching any file bytes.
        if (declaredLength is long declared && declared != expectedLength)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "Chunk size does not match the expected size.");
        }

        var handle = session.TryAcquireWriteHandle();
        if (handle is null)
        {
            throw new StorageException(StatusCodes.Status404NotFound, "Upload session is no longer active.");
        }

        var buffer = ArrayPool<byte>.Shared.Rent(CopyBufferSize);
        long written = 0;
        try
        {
            var offset = (long)index * session.ChunkSize;
            while (true)
            {
                var read = await input.ReadAsync(buffer.AsMemory(0, buffer.Length), cancellationToken);
                if (read == 0)
                {
                    break;
                }

                if (written + read > expectedLength)
                {
                    throw new StorageException(StatusCodes.Status400BadRequest, "Chunk size exceeds the expected size.");
                }

                // Direct write at the exact file offset: parallel chunks never block each other.
                await RandomAccess.WriteAsync(handle, buffer.AsMemory(0, read), offset + written, cancellationToken);
                written += read;
            }

            if (written != expectedLength)
            {
                throw new StorageException(StatusCodes.Status400BadRequest, "Chunk size does not match the expected size.");
            }

            session.MarkChunkReceived(index);
            return new ChunkPartResult(index, written);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
            session.ReleaseWriteHandle();
        }
    }

    public async Task<UploadResult> CompleteChunkedUploadAsync(string uploadId, CancellationToken cancellationToken)
    {
        RemoveExpiredSessionsIfDue();
        if (!_chunkedSessions.TryGetValue(uploadId, out var session))
        {
            throw new StorageException(StatusCodes.Status404NotFound, "Upload session not found or expired.");
        }

        var missing = session.GetMissingChunks();
        if (missing.Count > 0)
        {
            throw new ChunkedUploadIncompleteException(missing);
        }

        if (!session.TryBeginComplete())
        {
            throw new StorageException(StatusCodes.Status409Conflict, "Upload session is busy or no longer active.");
        }

        // Claim the session so a concurrent cancel request cannot delete the temporary file
        // while the final checksum and move are in progress.
        _chunkedSessions.TryRemove(uploadId, out _);
        try
        {
            await session.FlushAsync(cancellationToken);
            var actualHash = await session.ComputeSha256Async(cancellationToken);
            var actualSha256 = Convert.ToHexString(actualHash).ToLowerInvariant();

            // Re-check conflicts right before publishing: another upload may have claimed the name.
            var destination = ResolvePath(session.RelativePath);
            if (Directory.Exists(destination))
            {
                throw new StorageException(StatusCodes.Status409Conflict, "A folder already exists at this path.");
            }

            if (!session.Overwrite && File.Exists(destination))
            {
                throw new StorageException(StatusCodes.Status409Conflict, "A file with this name already exists.");
            }

            session.CloseHandle();
            File.Move(session.TemporaryPath, destination, true);
            session.MarkFinalized();
            session.DisposeAndDelete();
            InvalidateStatsCache();
            return new UploadResult(session.ExpectedSize, actualSha256);
        }
        catch
        {
            session.DisposeAndDelete();
            throw;
        }
    }

    public bool CancelChunkedUpload(string uploadId)
    {
        if (!_chunkedSessions.TryRemove(uploadId, out var session))
        {
            return false;
        }

        session.DisposeAndDelete();
        return true;
    }

    public void CleanupExpiredSessions() => RemoveExpiredSessions();

    private void RemoveExpiredSessionsIfDue()
    {
        var now = Environment.TickCount64;
        var last = Interlocked.Read(ref _lastSessionCleanupTicks);
        if (now - last < 60_000)
        {
            return;
        }

        if (Interlocked.CompareExchange(ref _lastSessionCleanupTicks, now, last) != last)
        {
            return;
        }

        RemoveExpiredSessions();
    }

    private void RemoveExpiredSessions()
    {
        Interlocked.Exchange(ref _lastSessionCleanupTicks, Environment.TickCount64);
        var cutoff = DateTime.UtcNow.Ticks - ChunkSessionTimeout.Ticks;
        foreach (var pair in _chunkedSessions)
        {
            if (pair.Value.IsExpired(cutoff) && _chunkedSessions.TryRemove(pair.Key, out var removed))
            {
                removed.DisposeAndDelete();
            }
        }
    }

    public void CreateFolder(string? parentPath, string name)
    {
        var safeName = ValidateName(name);
        var parent = ResolvePath(NormalizeRelativePath(parentPath));
        if (!Directory.Exists(parent))
        {
            throw new StorageException(StatusCodes.Status404NotFound, "Parent folder not found.");
        }

        var target = Path.Combine(parent, safeName);
        if (File.Exists(target) || Directory.Exists(target))
        {
            throw new StorageException(StatusCodes.Status409Conflict, "An item with this name already exists.");
        }

        Directory.CreateDirectory(target);
        InvalidateStatsCache();
    }

    public string Rename(string relativePath, string newName)
    {
        var normalized = NormalizeRelativePath(relativePath);
        if (normalized.Length == 0)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "The root folder cannot be renamed.");
        }

        var source = ResolvePath(normalized);
        if (!File.Exists(source) && !Directory.Exists(source))
        {
            throw new StorageException(StatusCodes.Status404NotFound, "Item not found.");
        }

        var target = Path.Combine(Path.GetDirectoryName(source) ?? _root, ValidateName(newName));
        var targetRelative = Path.GetRelativePath(_root, target);
        target = ResolvePath(targetRelative);
        if (string.Equals(source, target, PathComparison))
        {
            return ToClientPath(targetRelative);
        }

        if (File.Exists(target) || Directory.Exists(target))
        {
            throw new StorageException(StatusCodes.Status409Conflict, "An item with this name already exists.");
        }

        if (Directory.Exists(source))
        {
            Directory.Move(source, target);
        }
        else
        {
            File.Move(source, target);
        }

        InvalidateStatsCache();
        return ToClientPath(targetRelative);
    }

    public void Delete(string relativePath)
    {
        var normalized = NormalizeRelativePath(relativePath);
        if (normalized.Length == 0)
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "The root folder cannot be deleted.");
        }

        var fullPath = ResolvePath(normalized);
        if (Directory.Exists(fullPath))
        {
            DeleteDirectoryWithoutFollowingLinks(fullPath);
        }
        else if (File.Exists(fullPath))
        {
            File.Delete(fullPath);
        }
        else
        {
            throw new StorageException(StatusCodes.Status404NotFound, "Item not found.");
        }

        InvalidateStatsCache();
    }

    public FileStream OpenRead(string relativePath)
    {
        var fullPath = ResolvePath(NormalizeRelativePath(relativePath));
        if (!File.Exists(fullPath))
        {
            throw new StorageException(StatusCodes.Status404NotFound, "File not found.");
        }

        return new FileStream(
            fullPath,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            CopyBufferSize,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
    }

    public async Task<string> CreateTemporaryZipAsync(string relativePath, CancellationToken cancellationToken)
    {
        var normalized = NormalizeRelativePath(relativePath);
        var directory = ResolvePath(normalized);
        if (!Directory.Exists(directory))
        {
            throw new StorageException(StatusCodes.Status404NotFound, "Folder not found.");
        }

        var folderStats = CalculateStats(directory);
        EnsureSufficientFreeSpace(
            AddMargin(folderStats.TotalBytes),
            "Not enough free disk space to create the archive.");

        var archiveRootName = Path.GetFileName(directory);
        var temporaryPath = Path.Combine(_root, $".nas-zip-{Guid.NewGuid():N}.tmp");
        try
        {
            await using (var output = new FileStream(
                             temporaryPath,
                             FileMode.CreateNew,
                             FileAccess.Write,
                             FileShare.None,
                             CopyBufferSize,
                             FileOptions.Asynchronous | FileOptions.SequentialScan))
            {
                using (var archive = new ZipArchive(output, ZipArchiveMode.Create, true, Encoding.UTF8))
                {
                    archive.CreateEntry($"{archiveRootName}/", CompressionLevel.NoCompression);
                    await AddDirectoryToZipAsync(directory, archiveRootName, archive, cancellationToken);
                }

                await output.FlushAsync(cancellationToken);
            }

            return temporaryPath;
        }
        catch
        {
            TryDeleteFile(temporaryPath);
            throw;
        }
    }

    public void DeleteTemporaryZip(string path)
    {
        try
        {
            var fullPath = Path.GetFullPath(path);
            var name = Path.GetFileName(fullPath);
            if (fullPath.StartsWith(_rootPrefix, PathComparison) && IsZipTemporaryName(name) && File.Exists(fullPath))
            {
                File.Delete(fullPath);
            }
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    private StorageStats CalculateStats(string directory)
    {
        long totalBytes = 0;
        long fileCount = 0;
        var pending = new Stack<DirectoryInfo>();
        pending.Push(new DirectoryInfo(directory));

        while (pending.Count > 0)
        {
            var current = pending.Pop();
            foreach (var entry in current.EnumerateFileSystemInfos())
            {
                if (IsHiddenName(entry.Name))
                {
                    continue;
                }

                if ((entry.Attributes & FileAttributes.ReparsePoint) != 0)
                {
                    continue;
                }

                if (entry is DirectoryInfo childDirectory)
                {
                    pending.Push(childDirectory);
                }
                else if (entry is FileInfo file)
                {
                    totalBytes += file.Length;
                    fileCount++;
                }
            }
        }

        return new StorageStats(totalBytes, fileCount);
    }

    private static long AddMargin(long bytes) =>
        bytes > long.MaxValue - FreeSpaceMarginBytes ? long.MaxValue : bytes + FreeSpaceMarginBytes;

    private void EnsureSufficientFreeSpace(long requiredBytes, string message)
    {
        var root = Path.GetPathRoot(_root);
        if (string.IsNullOrEmpty(root))
        {
            return;
        }

        long availableFreeSpace;
        try
        {
            availableFreeSpace = new DriveInfo(root).AvailableFreeSpace;
        }
        catch (Exception exception) when (exception is IOException or NotSupportedException or UnauthorizedAccessException or ArgumentException)
        {
            Console.WriteLine($"Warning: unable to check free disk space for '{_root}': {exception.Message}");
            return;
        }

        if (availableFreeSpace < requiredBytes)
        {
            throw new StorageException(StatusCodes.Status507InsufficientStorage, message);
        }
    }

    private async Task AddDirectoryToZipAsync(
        string directory,
        string archivePath,
        ZipArchive archive,
        CancellationToken cancellationToken)
    {
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
        {
            var name = Path.GetFileName(entry);
            if (IsHiddenName(name))
            {
                continue;
            }

            var attributes = GetAttributes(entry);
            if ((attributes & FileAttributes.ReparsePoint) != 0)
            {
                continue;
            }

            var entryPath = $"{archivePath}/{name}";
            if ((attributes & FileAttributes.Directory) != 0)
            {
                archive.CreateEntry($"{entryPath}/", CompressionLevel.NoCompression);
                await AddDirectoryToZipAsync(entry, entryPath, archive, cancellationToken);
                continue;
            }

            var zipEntry = archive.CreateEntry(entryPath, CompressionLevel.NoCompression);
            await using var source = new FileStream(
                entry,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                CopyBufferSize,
                FileOptions.Asynchronous | FileOptions.SequentialScan);
            await using var destination = zipEntry.Open();
            await source.CopyToAsync(destination, CopyBufferSize, cancellationToken);
        }
    }

    private async Task<byte[]> HashFileAsync(string path, CancellationToken cancellationToken)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = ArrayPool<byte>.Shared.Rent(CopyBufferSize);
        try
        {
            await using var stream = new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                CopyBufferSize,
                FileOptions.Asynchronous | FileOptions.SequentialScan);
            while (true)
            {
                var read = await stream.ReadAsync(buffer.AsMemory(0, buffer.Length), cancellationToken);
                if (read == 0)
                {
                    break;
                }

                hash.AppendData(buffer, 0, read);
            }

            return hash.GetHashAndReset();
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    private void EnsureDirectoryChain(string relativeDirectory)
    {
        if (relativeDirectory.Length == 0)
        {
            return;
        }

        var current = _root;
        foreach (var segment in relativeDirectory.Split(
                     [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
                     StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, segment);
            if (File.Exists(current) && !Directory.Exists(current))
            {
                throw new StorageException(StatusCodes.Status409Conflict, "A part of the path is occupied by a file.");
            }

            if (!Directory.Exists(current))
            {
                Directory.CreateDirectory(current);
            }

            if ((GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
            {
                throw new StorageException(StatusCodes.Status400BadRequest, "Symbolic links inside the storage are not allowed.");
            }
        }
    }

    private string ResolvePath(string? relativePath)
    {
        var normalized = NormalizeRelativePath(relativePath);
        var fullPath = normalized.Length == 0 ? _root : Path.GetFullPath(Path.Combine(_root, normalized));
        if (!string.Equals(fullPath, _root, PathComparison) && !fullPath.StartsWith(_rootPrefix, PathComparison))
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "The path points outside the storage.");
        }

        var current = _root;
        foreach (var segment in normalized.Split(
                     [Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar],
                     StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, segment);
            try
            {
                if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                {
                    throw new StorageException(StatusCodes.Status400BadRequest, "Symbolic links inside the storage are not allowed.");
                }
            }
            catch (FileNotFoundException)
            {
            }
            catch (DirectoryNotFoundException)
            {
            }
        }

        return fullPath;
    }

    private static string NormalizeRelativePath(string? relativePath)
    {
        if (relativePath is null || relativePath.Length == 0)
        {
            return string.Empty;
        }

        if (Path.IsPathRooted(relativePath) || relativePath.StartsWith('/') || relativePath.StartsWith('\\'))
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "Absolute paths are not allowed.");
        }

        var segments = relativePath.Replace('\\', '/').Split('/', StringSplitOptions.RemoveEmptyEntries);
        foreach (var segment in segments)
        {
            if (segment is "." or "..")
            {
                throw new StorageException(StatusCodes.Status400BadRequest, "Invalid path.");
            }

            _ = ValidateName(segment);
        }

        return string.Join(Path.DirectorySeparatorChar, segments);
    }

    private static string ValidateName(string name)
    {
        if (string.IsNullOrWhiteSpace(name)
            || name.Length > 255
            || name is "." or ".."
            || IsHiddenName(name)
            || name.EndsWith(' ')
            || name.EndsWith('.')
            || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
            || name.Any(character => character < 32 || "<>:\"/\\|?*".Contains(character)))
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "The name contains invalid characters.");
        }

        var stem = name.Split('.')[0];
        if (ReservedWindowsNames.Contains(stem))
        {
            throw new StorageException(StatusCodes.Status400BadRequest, "This name is reserved by the system.");
        }

        return name;
    }

    private static bool IsValidSha256(string? value)
    {
        if (value is null || value.Length != 64)
        {
            return false;
        }

        return value.All(Uri.IsHexDigit);
    }

    private static string CombineRelative(string parent, string name) =>
        parent.Length == 0 ? name : $"{parent}{Path.DirectorySeparatorChar}{name}";

    private static string ToClientPath(string path) =>
        path.Replace(Path.DirectorySeparatorChar, '/').Replace(Path.AltDirectorySeparatorChar, '/');

    private static bool IsHiddenName(string name) => name.Length > 0 && name[0] == '.';

    private static bool IsTemporaryName(string name) =>
        (name.StartsWith(".upload-", StringComparison.OrdinalIgnoreCase)
         || name.StartsWith(".chunked-", StringComparison.OrdinalIgnoreCase)
         || IsZipTemporaryName(name))
        && name.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase);

    private static bool IsZipTemporaryName(string name) =>
        name.StartsWith(".nas-zip-", StringComparison.OrdinalIgnoreCase)
        && name.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase);

    private static FileAttributes GetAttributes(string path) => File.GetAttributes(path);

    private static void TryDeleteFile(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    private static void DeleteDirectoryWithoutFollowingLinks(string directory)
    {
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
        {
            var attributes = GetAttributes(entry);
            if ((attributes & FileAttributes.ReparsePoint) != 0)
            {
                if ((attributes & FileAttributes.Directory) != 0)
                {
                    Directory.Delete(entry);
                }
                else
                {
                    File.Delete(entry);
                }
            }
            else if ((attributes & FileAttributes.Directory) != 0)
            {
                DeleteDirectoryWithoutFollowingLinks(entry);
            }
            else
            {
                File.Delete(entry);
            }
        }

        Directory.Delete(directory);
    }

    // Tracks one parallel chunked upload. The file handle stays open for the lifetime of the
    // session so chunk requests write directly at their offsets with RandomAccess.WriteAsync.
    private sealed class ChunkedUploadSession
    {
        private readonly object _sync = new();
        private readonly HashSet<int> _received = new();
        private readonly FileStream _stream;
        private long _lastActivityTicks = DateTime.UtcNow.Ticks;
        private int _activeWrites;
        private bool _completing;
        private bool _disposeRequested;
        private bool _disposed;
        private bool _finalized;

        public ChunkedUploadSession(
            string uploadId,
            string relativePath,
            string temporaryPath,
            long expectedSize,
            int chunkSize,
            int chunkCount,
            bool overwrite,
            FileStream stream)
        {
            UploadId = uploadId;
            RelativePath = relativePath;
            TemporaryPath = temporaryPath;
            ExpectedSize = expectedSize;
            ChunkSize = chunkSize;
            ChunkCount = chunkCount;
            Overwrite = overwrite;
            _stream = stream;
        }

        public string UploadId { get; }
        public string RelativePath { get; }
        public string TemporaryPath { get; }
        public long ExpectedSize { get; }
        public int ChunkSize { get; }
        public int ChunkCount { get; }
        public bool Overwrite { get; }

        public long GetChunkLength(int index)
        {
            if (index < ChunkCount - 1)
            {
                return ChunkSize;
            }

            return ExpectedSize - (long)index * ChunkSize;
        }

        public bool IsExpired(long cutoffTicks) => Volatile.Read(ref _lastActivityTicks) < cutoffTicks;

        public SafeFileHandle? TryAcquireWriteHandle()
        {
            lock (_sync)
            {
                if (_disposed || _disposeRequested || _completing)
                {
                    return null;
                }

                _activeWrites++;
                Touch();
                return _stream.SafeFileHandle;
            }
        }

        public void ReleaseWriteHandle()
        {
            lock (_sync)
            {
                _activeWrites--;
                if (_activeWrites == 0 && _disposeRequested)
                {
                    DisposeCore();
                }
            }
        }

        public void MarkChunkReceived(int index)
        {
            lock (_sync)
            {
                _received.Add(index);
                Touch();
            }
        }

        public IReadOnlyList<int> GetMissingChunks()
        {
            lock (_sync)
            {
                var missing = new List<int>();
                for (var index = 0; index < ChunkCount; index++)
                {
                    if (!_received.Contains(index))
                    {
                        missing.Add(index);
                    }
                }

                return missing;
            }
        }

        public bool TryBeginComplete()
        {
            lock (_sync)
            {
                if (_disposed || _disposeRequested || _completing || _activeWrites > 0)
                {
                    return false;
                }

                _completing = true;
                Touch();
                return true;
            }
        }

        public async Task FlushAsync(CancellationToken cancellationToken)
        {
            await _stream.FlushAsync(cancellationToken);
        }

        public async Task<byte[]> ComputeSha256Async(CancellationToken cancellationToken)
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buffer = ArrayPool<byte>.Shared.Rent(CopyBufferSize);
            try
            {
                var handle = _stream.SafeFileHandle;
                long offset = 0;
                while (offset < ExpectedSize)
                {
                    var toRead = (int)Math.Min(buffer.Length, ExpectedSize - offset);
                    var read = await RandomAccess.ReadAsync(
                        handle,
                        buffer.AsMemory(0, toRead),
                        offset,
                        cancellationToken);
                    if (read == 0)
                    {
                        throw new StorageException(StatusCodes.Status422UnprocessableEntity, "The uploaded file is incomplete.");
                    }

                    hash.AppendData(buffer, 0, read);
                    offset += read;
                }

                return hash.GetHashAndReset();
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(buffer);
            }
        }

        public void CloseHandle()
        {
            lock (_sync)
            {
                if (_disposed)
                {
                    return;
                }

                _disposed = true;
                try
                {
                    _stream.Dispose();
                }
                catch (IOException)
                {
                }
            }
        }

        public void MarkFinalized()
        {
            lock (_sync)
            {
                _finalized = true;
            }
        }

        public void DisposeAndDelete()
        {
            lock (_sync)
            {
                _disposeRequested = true;
                if (_activeWrites == 0)
                {
                    DisposeCore();
                }
            }
        }

        private void DisposeCore()
        {
            if (!_disposed)
            {
                _disposed = true;
                try
                {
                    _stream.Dispose();
                }
                catch (IOException)
                {
                }
            }

            if (!_finalized)
            {
                TryDeleteFile(TemporaryPath);
            }
        }

        private void Touch()
        {
            Volatile.Write(ref _lastActivityTicks, DateTime.UtcNow.Ticks);
        }
    }
}
