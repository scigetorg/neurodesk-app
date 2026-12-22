# Connecting to a remote Neurodesk Server

Sciget creates new Neurodesk sessions by launching a locally running Neurodesk server and connecting to it. It can also connect to an existing Neurodesk server instance that is running remotely. In order to connect to a server, click the `Connect to remote Neurodesk server..` button in the Start section of the Welcome Page.

<img src="media/start-session-connect.png" alt="Connect to server" width=250 />

This will launch a dialog that automatically lists the remote Neurodesk server instances.

<img src="media/connect-to-server.png" alt="Connect to server list" width=700 />

Select a server from the list or enter the URL of the Neurodesk application server. If the server requires a token for authentication, make sure to include it as a query parameter of the URL as well (`/lab?token=<token-value>`). After entering a URL hit `Enter` key to connect.

If the `Persist session data` option is checked, then the session information is stored and Sciget will re-use this data on the next launch. If this option is not checked, the session data is automatically deleted at the next launch and servers requiring authentication will prompt for re-login.

You can delete the stored session data manually at any time by using the `Clear History` option in the Privacy tab of Settings dialog.

<img src="media/settings-privacy.png" alt="Clear History" width=800 />

# Configuration and data files

Sciget stores data in ~/neurodesktop-storage as default.

# Uninstalling Sciget

## Debian, Ubuntu Linux

```bash
sudo apt-get purge neurodeskapp # remove application
sudo rm /usr/bin/neurodeskapp # remove command symlink

# to remove application cache
rm -rf ~/.config/neurodeskapp
```

This also removes the CrumbleCracker cache, including persistent session home
folders. See [Clean the CrumbleCracker cache](#clean-the-crumblecracker-cache).

## Red Hat, Fedora, SUSE Linux

```bash
sudo rpm -e neurodeskapp # remove application
sudo rm /usr/bin/neurodeskapp # remove command symlink

# to remove application cache
rm -rf ~/.config/neurodeskapp
```

This also removes the CrumbleCracker cache, including persistent session home
folders. See [Clean the CrumbleCracker cache](#clean-the-crumblecracker-cache).

## Arch-based distributions

```bash
sudo pacman -Rs neurodeskapp-bin
```

## macOS

Find the application installation `NeurodeskApp.app` in Finder (in /Applications or ~/Applications) and move to Trash by using `CMD + Delete`. Clean other application generated files using:

```bash
rm -rf ~/Library/neurodeskapp # to remove application cache
rm -rf ~/Library/Application\ Support/neurodeskapp # to remove user data
```

This also removes the CrumbleCracker cache, including persistent session home
folders. See [Clean the CrumbleCracker cache](#clean-the-crumblecracker-cache).

## Windows

On Windows, go to `Windows Apps & Features` dialog using `Start Menu` -> `Settings` -> `Apps` and uninstall Sciget application as shown below.

In order to remove application cache, delete `C:\Users\<username>\AppData\Roaming\neurodeskapp` directory.

# Remove leftover TinyRange data

Versions before 2.3.0 used TinyRange, which kept its build cache and the
persistent home volume in the `build` folder of the storage directory. The app
no longer uses or removes this folder. Once you have copied anything you need
out of your old TinyRange home, you can delete it:

## Linux and macOS

```bash
rm -rf ~/neurodesktop-storage/build
```

## Windows

Delete the `C:\neurodesktop-storage\build` directory.

# Clean the CrumbleCracker cache

CrumbleCracker sessions keep a cache in the app's user data folder, one per
working directory:

| OS      | Folder                                                             |
| ------- | ------------------------------------------------------------------ |
| Linux   | `~/.config/neurodeskapp/crumblecracker/`                           |
| macOS   | `~/Library/Application Support/neurodeskapp/crumblecracker/`       |
| Windows | `C:\Users\<username>\AppData\Roaming\neurodeskapp\crumblecracker\` |

Each `workspace-<hash>` folder holds the downloaded image layers (usually
several GB), the VM runtime and, on Linux and macOS, the session's persistent
home folder (`/home/jovyan`). The app never removes these folders, so every
working directory you start a session from adds another one.

Quit the app before deleting anything. Files in your storage directory
(`~/neurodesktop-storage`) and in any additional folder you mounted are not in
the cache and are not affected. After a cache is deleted, the next session from
that working directory downloads the image again.

To delete only the images and keep the home folders, close all CrumbleCracker
sessions, open **Settings**, select **CrumbleCracker image cache** under
**Clear History** and click **Clear selected**. This clears the images of every
working directory. To also delete home folders, use the commands below.

## Linux and macOS

Deleting a workspace folder also deletes the home folder of sessions started
from that working directory. Copy anything you need out of `/home/jovyan` (for
example into `~/neurodesktop-storage`) first.

To find the folder for one working directory, hash its absolute path:

```bash
# Linux
echo "workspace-$(printf %s /path/to/working/dir | sha256sum | cut -c1-24)"
# macOS
echo "workspace-$(printf %s /path/to/working/dir | shasum -a 256 | cut -c1-24)"
```

Use the path without a trailing slash. To remove every CrumbleCracker cache:

```bash
rm -rf ~/.config/neurodeskapp/crumblecracker                         # Linux
rm -rf ~/Library/Application\ Support/neurodeskapp/crumblecracker    # macOS
```

## Windows

Windows sessions use a temporary home folder, so the cache holds only the image
and runtime. Delete the
`C:\Users\<username>\AppData\Roaming\neurodeskapp\crumblecracker` directory.
