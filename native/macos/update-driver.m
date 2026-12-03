#import <AppKit/AppKit.h>
#import <Sparkle/Sparkle.h>

static void sendEvent(NSString *type, NSDictionary *fields) {
  NSMutableDictionary *event = [fields mutableCopy];
  event[@"type"] = type;
  NSData *line = [NSJSONSerialization dataWithJSONObject:event options:0 error:NULL];
  fwrite(line.bytes, 1, line.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

@interface UpdateDriver : NSObject <SPUUserDriver>
@property NSString *expectedVersion;
@property uint64_t total;
@property uint64_t transferred;
@end

@implementation UpdateDriver
- (void)showUpdatePermissionRequest:(SPUUpdatePermissionRequest *)request reply:(void (^)(SUUpdatePermissionResponse *))reply {
  reply([[SUUpdatePermissionResponse alloc] initWithAutomaticUpdateChecks:NO sendSystemProfile:NO]);
}
- (void)showUserInitiatedUpdateCheckWithCancellation:(void (^)(void))cancel {}
- (void)showUpdateFoundWithAppcastItem:(SUAppcastItem *)item state:(SPUUserUpdateState *)state reply:(void (^)(SPUUserUpdateChoice))reply {
  if (!self.expectedVersion) {
    sendEvent(@"available", @{@"version": item.displayVersionString, @"date": item.dateString ?: @""});
    exit(0);
  }
  if (![item.displayVersionString isEqualToString:self.expectedVersion] ||
      ![item.versionString isEqualToString:self.expectedVersion]) {
    sendEvent(@"error", @{@"message": @"更新源版本已变更，请重新检查。"});
    exit(1);
  }
  reply(SPUUserUpdateChoiceInstall);
}
- (void)showUpdateReleaseNotesWithDownloadData:(SPUDownloadData *)data {}
- (void)showUpdateReleaseNotesFailedToDownloadWithError:(NSError *)error {}
- (void)showUpdateNotFoundWithError:(NSError *)error acknowledgement:(void (^)(void))ack {
  sendEvent(@"current", @{});
  exit(0);
}
- (void)showUpdaterError:(NSError *)error acknowledgement:(void (^)(void))ack {
  sendEvent(@"error", @{@"message": error.localizedDescription ?: @"更新失败"});
  exit(1);
}
- (void)showDownloadInitiatedWithCancellation:(void (^)(void))cancel {}
- (void)showDownloadDidReceiveExpectedContentLength:(uint64_t)length {
  self.total = length;
}
- (void)showDownloadDidReceiveDataOfLength:(uint64_t)length {
  self.transferred += length;
  sendEvent(@"progress", @{@"total": @(self.total), @"transferred": @(self.transferred)});
}
- (void)showDownloadDidStartExtractingUpdate {
  sendEvent(@"verifying", @{});
}
- (void)showExtractionReceivedProgress:(double)progress {}
- (void)showReadyToInstallAndRelaunch:(void (^)(SPUUserUpdateChoice))reply {
  sendEvent(@"installing", @{});
  reply(SPUUserUpdateChoiceInstall);
}
- (void)showInstallingUpdateWithApplicationTerminated:(BOOL)terminated retryTerminatingApplication:(void (^)(void))retry {}
- (void)showUpdateInstalledAndRelaunched:(BOOL)relaunched acknowledgement:(void (^)(void))ack {
  ack();
  exit(relaunched ? 0 : 1);
}
- (void)dismissUpdateInstallation {}
@end

static SPUUpdater *updater;
int main(int argc, char *argv[]) {
  @autoreleasepool {
    if (argc < 2 || argc > 3) return 2;
    NSBundle *host = [NSBundle bundleWithPath:@(argv[1])];
    NSString *driverPath = [[host.executableURL.path stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"MoyuUpdateDriver"];
    if (!host.bundleIdentifier || ![driverPath.stringByResolvingSymlinksInPath isEqualToString:[@(argv[0]) stringByResolvingSymlinksInPath]]) return 2;
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    dispatch_async(dispatch_get_main_queue(), ^{
      UpdateDriver *driver = [UpdateDriver new];
      if (argc == 3) driver.expectedVersion = @(argv[2]);
      updater = [[SPUUpdater alloc] initWithHostBundle:host applicationBundle:host userDriver:driver delegate:nil];
      NSError *error;
      if (![updater startUpdater:&error]) {
        sendEvent(@"error", @{@"message": error.localizedDescription ?: @"无法启动更新"});
        exit(1);
      }
      [updater checkForUpdates];
    });
    [NSApp run];
  }
}
