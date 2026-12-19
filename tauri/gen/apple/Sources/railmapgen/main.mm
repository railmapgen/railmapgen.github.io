// tauri::mobile_entry_point supplies the UIKit application and plugin runtime.
extern "C" void start_app();
int main(int argc, char *argv[]) {
    start_app();
    return 0;
}
