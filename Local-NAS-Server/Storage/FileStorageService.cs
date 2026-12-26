using System.Buffers;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;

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

public sealed class StorageException(int statusCode, string message) : Exception(message)
{
    public int StatusCode { get; } = statusCode;
}

public sealed class FileStorageService : IFileStorage
{
    private const int CopyBufferSize = 128 * 1024;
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

    public StorageStats GetStats() => CalculateStats(_root);

    public StorageListing GetListing(string? relativePath)
    {
        var normalized = NormalizeRelativePath(relativePath);
        var directory = ResolvePath(normalized);
        if (!Directory.Exists(directory))
        {
            throw new StorageException(StatusCodes.Status404NotFound, "Folder not found.");
        }

        var items = new List<StorageItem>();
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

            var childPath = CombineRelative(normalized, name);
            var clientPath = ToClientPath(childPath);
            if ((attributes & FileAttributes.Directory) != 0)
            {
                var stats = CalculateStats(entry);
                items.Add(new StorageItem(name, clientPath, true, stats.TotalBytes, stats.FileCount));
            }
            else
            {
                var info = new FileInfo(entry);
                items.Add(new StorageItem(name, clientPath, false, info.Length, 0));
            }
        }

        items.Sort((left, right) =>
        {
            var typeOrder = right.IsDirectory.CompareTo(left.IsDirectory);
            return typeOrder != 0 ? typeOrder : StringComparer.OrdinalIgnoreCase.Compare(left.Name, right.Name);
        });

        return new StorageListing(ToClientPath(normalized), CalculateStats(directory), items);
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
        var results = new List<VerificationResult>();
        foreach (var file in files)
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
            return new UploadResult(received, actualSha256);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
            TryDeleteFile(temporaryPath);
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
        var pending = new Stack<string>();
        pending.Push(directory);

        while (pending.Count > 0)
        {
            var current = pending.Pop();
            foreach (var entry in Directory.EnumerateFileSystemEntries(current))
            {
                if (IsHiddenName(Path.GetFileName(entry)))
                {
                    continue;
                }

                var attributes = GetAttributes(entry);
                if ((attributes & FileAttributes.ReparsePoint) != 0)
                {
                    continue;
                }

                if ((attributes & FileAttributes.Directory) != 0)
                {
                    pending.Push(entry);
                }
                else
                {
                    totalBytes += new FileInfo(entry).Length;
                    fileCount++;
                }
            }
        }

        return new StorageStats(totalBytes, fileCount);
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
        (name.StartsWith(".upload-", StringComparison.OrdinalIgnoreCase) || IsZipTemporaryName(name))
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
}
