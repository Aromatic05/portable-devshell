#import <CoreGraphics/CoreGraphics.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <Foundation/Foundation.h>
#import <ImageIO/ImageIO.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>

#include <stddef.h>
#include <stdint.h>

typedef void (*DevshellSckFrameCallback)(
    void *user_ctx,
    uint32_t width,
    uint32_t height,
    float scale,
    const uint8_t *jpeg_data,
    size_t jpeg_len
);

@interface DevshellSckSession : NSObject <SCStreamOutput, SCStreamDelegate>
@property (nonatomic, strong) SCStream *stream;
@property (nonatomic, strong) dispatch_queue_t queue;
@property (nonatomic, strong) CIContext *ciContext;
@property (nonatomic, assign) CGColorSpaceRef colorSpace;
@property (nonatomic, assign) DevshellSckFrameCallback callback;
@property (nonatomic, assign) void *userCtx;
@property (nonatomic, assign) float frameScale;
@property (nonatomic, assign) BOOL stopped;
@end

@implementation DevshellSckSession

- (instancetype)initWithCallback:(DevshellSckFrameCallback)cb userCtx:(void *)ctx {
    self = [super init];
    if (self) {
        _callback = cb;
        _userCtx = ctx;
        _stopped = NO;
        _queue = dispatch_queue_create("com.devshell.computer.sck", DISPATCH_QUEUE_SERIAL);
        _ciContext = [CIContext contextWithOptions:@{
            kCIContextUseSoftwareRenderer: @NO,
        }];
        _colorSpace = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    }
    return self;
}

- (void)dealloc {
    if (_colorSpace != NULL) {
        CGColorSpaceRelease(_colorSpace);
        _colorSpace = NULL;
    }
}

- (void)stream:(SCStream *)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
                   ofType:(SCStreamOutputType)type {
    (void)stream;
    if (self.stopped || type != SCStreamOutputTypeScreen) {
        return;
    }
    if (!CMSampleBufferIsValid(sampleBuffer)) {
        return;
    }
    CVImageBufferRef pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (pixelBuffer == NULL) {
        return;
    }

    @autoreleasepool {
        size_t width = CVPixelBufferGetWidth(pixelBuffer);
        size_t height = CVPixelBufferGetHeight(pixelBuffer);
        if (width == 0 || height == 0) {
            return;
        }
        CIImage *ciImage = [CIImage imageWithCVPixelBuffer:pixelBuffer];
        if (ciImage == nil) {
            return;
        }
        NSDictionary *options = @{
            (id)kCGImageDestinationLossyCompressionQuality: @(0.50),
        };
        NSData *jpeg = [self.ciContext JPEGRepresentationOfImage:ciImage
                                                      colorSpace:self.colorSpace
                                                         options:options];
        if (jpeg != nil && jpeg.length > 0 && self.callback != NULL && !self.stopped) {
            self.callback(
                self.userCtx,
                (uint32_t)width,
                (uint32_t)height,
                self.frameScale > 0.0f ? self.frameScale : 1.0f,
                (const uint8_t *)jpeg.bytes,
                (size_t)jpeg.length
            );
        }
    }
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    (void)error;
    self.stopped = YES;
}

@end

void *devshell_sck_start(uint32_t fps, DevshellSckFrameCallback cb, void *user_ctx) {
    if (@available(macOS 12.3, *)) {
        @autoreleasepool {
            if (cb == NULL) {
                return NULL;
            }
            if (fps == 0) {
                fps = 10;
            }
            if (fps > 30) {
                fps = 30;
            }

            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            __block SCShareableContent *content = nil;
            __block NSError *contentErr = nil;

            [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                                       onScreenWindowsOnly:YES
                                                         completionHandler:^(SCShareableContent *c, NSError *err) {
                content = c;
                contentErr = err;
                dispatch_semaphore_signal(sem);
            }];

            if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC))) != 0) {
                return NULL;
            }
            if (contentErr != nil || content == nil || content.displays.count == 0) {
                return NULL;
            }

            CGDirectDisplayID mainId = CGMainDisplayID();
            SCDisplay *targetDisplay = content.displays.firstObject;
            for (SCDisplay *d in content.displays) {
                if (d.displayID == mainId) {
                    targetDisplay = d;
                    break;
                }
            }

            SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:targetDisplay
                                                              excludingWindows:@[]];
            SCStreamConfiguration *config = [[SCStreamConfiguration alloc] init];
            size_t logicalW = (size_t)targetDisplay.width;
            size_t logicalH = (size_t)targetDisplay.height;
            size_t outW = logicalW;
            size_t outH = logicalH;
            const size_t maxEdge = 1280;
            if (logicalW > maxEdge || logicalH > maxEdge) {
                double ratio = (double)maxEdge / (double)(logicalW > logicalH ? logicalW : logicalH);
                outW = (size_t)((double)logicalW * ratio + 0.5);
                outH = (size_t)((double)logicalH * ratio + 0.5);
                // Keep even dimensions for hardware scaler friendliness
                outW = (outW + 1) & ~(size_t)1;
                outH = (outH + 1) & ~(size_t)1;
            }
            config.width = outW;
            config.height = outH;
            config.minimumFrameInterval = CMTimeMake(1, (int32_t)fps);
            config.showsCursor = YES;
            config.queueDepth = 2;
            config.pixelFormat = kCVPixelFormatType_32BGRA;
            if (@available(macOS 13.0, *)) {
                config.capturesAudio = NO;
            }

            DevshellSckSession *session = [[DevshellSckSession alloc] initWithCallback:cb userCtx:user_ctx];
            session.frameScale = logicalW > 0 ? ((float)outW / (float)logicalW) : 1.0f;
            SCStream *stream = [[SCStream alloc] initWithFilter:filter
                                                  configuration:config
                                                       delegate:session];
            NSError *addErr = nil;
            if (![stream addStreamOutput:session
                                    type:SCStreamOutputTypeScreen
                      sampleHandlerQueue:session.queue
                                   error:&addErr]) {
                return NULL;
            }
            session.stream = stream;

            dispatch_semaphore_t startSem = dispatch_semaphore_create(0);
            __block NSError *startErr = nil;
            [stream startCaptureWithCompletionHandler:^(NSError *err) {
                startErr = err;
                dispatch_semaphore_signal(startSem);
            }];
            if (dispatch_semaphore_wait(startSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(3 * NSEC_PER_SEC))) != 0) {
                return NULL;
            }
            if (startErr != nil) {
                return NULL;
            }

            return (__bridge_retained void *)session;
        }
    }
    return NULL;
}

void devshell_sck_stop(void *handle) {
    if (handle == NULL) {
        return;
    }
    if (@available(macOS 12.3, *)) {
        @autoreleasepool {
            DevshellSckSession *session = (__bridge_transfer DevshellSckSession *)handle;
            session.stopped = YES;
            if (session.stream != nil) {
                dispatch_semaphore_t stopSem = dispatch_semaphore_create(0);
                [session.stream stopCaptureWithCompletionHandler:^(NSError *err) {
                    (void)err;
                    dispatch_semaphore_signal(stopSem);
                }];
                dispatch_semaphore_wait(stopSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1500 * NSEC_PER_MSEC)));
                session.stream = nil;
            }
            session.callback = NULL;
            session.userCtx = NULL;
        }
    }
}
